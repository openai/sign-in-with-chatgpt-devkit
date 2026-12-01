import { setTimeout as sleep } from "node:timers/promises"

import type { Block } from "@semantic-explorer/outline/block"
import type { Page } from "playwright"
/**
 * Drives the built content script against the synthetic pages in `fixtures/edge`, one family of
 * awkward markup or page behaviour per page: what it extracts, and what scroll-to, the highlight and
 * scroll sync do when the page is not a tidy static article.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest"

import type { ExtractResponse } from "../src/messages"
import { extractRequest, imageRequest, scrollSyncRequest, scrollToRequest } from "../src/messages"
import type { ExtensionBrowser } from "./browser"
import { inSequence, injectContentScript, launchExtension, sendToTab, tabIdOf } from "./browser"
import type { FixtureServer } from "./fixture-server"
import { startFixtureServer } from "./fixture-server"
import { startLoopbackServer } from "./loopback-server.ts"

type Opened = { readonly page: Page; readonly tabId: number }

const FILL =
  "The keeper wrote down the weather, the state of the lamp and the ships that passed, and he did so every evening without fail for eleven years."

let server: FixtureServer
let browser: ExtensionBrowser
const opened: Page[] = []

// A second origin that serves one picture without CORS headers, as most image hosts do.
const foreign = await startLoopbackServer({
  fetch: () =>
    new Response(
      '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#555"/></svg>',
      { headers: { "content-type": "image/svg+xml" } }
    ),
  port: 0,
})

beforeAll(async () => {
  server = await startFixtureServer()
  browser = await launchExtension({
    allowedOrigins: [new URL(server.baseURL).origin, foreign.url.origin],
  })
}, 60_000)

// Closed here rather than in each test, so a failed test does not leave its tab for the next one.
afterEach(async () => {
  await Promise.all(opened.splice(0).map((page) => page.close()))
})

afterAll(async () => {
  await browser.close()
  await server.stop()
  await foreign.stop(true)
})

const open = async (name: string): Promise<Opened> => {
  const page = await browser.context.newPage()
  opened.push(page)
  await page.goto(new URL(`edge/${name}.html`, server.baseURL).href)
  const tabId = await tabIdOf(browser.worker, page)
  await injectContentScript(browser.worker, tabId)
  return { page, tabId }
}

const extract = (tabId: number): Promise<ExtractResponse> =>
  sendToTab(browser.worker, tabId, extractRequest())

const extractPage = async (name: string): Promise<ExtractResponse> => {
  const { tabId } = await open(name)
  return await extract(tabId)
}

const texts = (blocks: readonly Block[]): string[] => blocks.map((block) => block.text)

const lines = (blocks: readonly Block[]): string[] =>
  blocks.map((block) => `${block.kind}${block.level === 0 ? "" : block.level}: ${block.text}`)

const paragraphs = (count: number, label = "Paragraph"): string[] =>
  Array.from({ length: count }, (_, position) => `${label} ${position + 1}. ${FILL}`)

const indexOf = (extraction: ExtractResponse, start: string): number => {
  const block = extraction.blocks.find((candidate) => candidate.text.startsWith(start))
  if (block === undefined) {
    throw new Error(`No block starts with ${start}`)
  }
  return block.index
}

const scrollTo = (tabId: number, extraction: ExtractResponse, index: number) =>
  sendToTab(browser.worker, tabId, scrollToRequest(index, index, extraction.fingerprint))

const pause = (ms: number): Promise<void> => sleep(ms)

/** Top of `selector` in the viewport, as the page itself measures it. */
const topOf = (page: Page, selector: string): Promise<number> =>
  page.evaluate((target) => {
    const element = document.querySelector(target)
    return element === null ? Number.NaN : element.getBoundingClientRect().top
  }, selector)

/** What the page can see of the highlight: the start of each highlighted range, and its rule. */
const highlightSeenByPage = (page: Page): Promise<{ ranges: string[]; styled: boolean }> =>
  page.evaluate(() => {
    const highlight = CSS.highlights.get("semantic-explorer")
    const ranges: string[] = []
    for (const range of highlight ?? []) {
      ranges.push(range.toString().slice(0, 14))
    }
    const styled = document.adoptedStyleSheets.some((sheet) =>
      [...sheet.cssRules].some((rule) => rule.cssText.includes("::highlight(semantic-explorer)"))
    )
    return { ranges, styled }
  })

/** Every viewport-block index the content scripts push during the next `ms` milliseconds. */
const viewportBlocksDuring = (ms: number): Promise<number[]> =>
  browser.worker.evaluate(async (duration) => {
    const seen: number[] = []
    const listener = (message: { readonly type?: string; readonly index?: number }): void => {
      if (message.type === "content/viewport-block" && message.index !== undefined) {
        seen.push(message.index)
      }
    }
    chrome.runtime.onMessage.addListener(listener)
    const { promise, resolve } = Promise.withResolvers<null>()
    setTimeout(() => resolve(null), duration)
    await promise
    chrome.runtime.onMessage.removeListener(listener)
    return seen
  }, ms)

/** Runs `sabotage` in the content script's own world, the only place its globals can be broken. */
const runInContentWorld = (tabId: number, sabotage: "clock" | "highlights"): Promise<void> =>
  browser.worker.evaluate(
    async ([id, what]) => {
      await chrome.scripting.executeScript({
        args: [what],
        func: (broken: string) => {
          const fail = (): never => {
            throw new Error(`sabotaged ${broken}`)
          }
          if (broken === "clock") {
            performance.now = fail
          } else {
            HighlightRegistry.prototype.set = fail
          }
        },
        target: { tabId: id },
      })
    },
    [tabId, sabotage] as const
  )

describe("extraction of awkward markup", () => {
  test.each(["ltr", "rtl"] as const)(
    "scrolling a %s column reader preserves all blocks and their fingerprint",
    async (direction) => {
      const { page, tabId } = await open("horizontal-scroll")
      const reader = page.locator("#reader")
      await reader.evaluate((element, dir) => {
        element.setAttribute("dir", dir)
      }, direction)
      const before = await extract(tabId)
      expect(texts(before.blocks)).toEqual([
        "The first column opens the account.",
        "The second column continues the account.",
        "The third column concludes the account.",
      ])
      const offset = await reader.evaluate(
        (element, left) => {
          element.scrollLeft = left
          return element.scrollLeft
        },
        direction === "ltr" ? 440 : -440
      )
      expect(Math.abs(offset)).toBe(440)
      const after = await extract(tabId)
      expect(after.blocks).toEqual(before.blocks)
      expect(after.fingerprint).toBe(before.fingerprint)
    }
  )

  test("a long article in a feed keeps its shorter peer", async () => {
    const { blocks } = await extractPage("article-feed")
    expect(blocks.map((block) => block.text)).toEqual([
      "North coast",
      "The survey party spent the entire winter recording the tides and wind speeds at each of the three stations on the coast.",
      "South coast",
      "Sampling starts in June.",
    ])
  })

  test("narrowing the main landmark to its article keeps the headline and standfirst", async () => {
    const { blocks } = await extractPage("article-standfirst")
    expect(lines(blocks).slice(0, 2)).toEqual([
      "heading2: Winter survey",
      "text: An account from the north coast.",
    ])
    expect(blocks.at(-1)?.text).toBe("They returned with a complete record in spring.")
  })

  test("removing a citation keeps the preceding standalone list item", async () => {
    const { blocks } = await extractPage("sibling-citation")
    expect(texts(blocks).slice(2)).toEqual(["Compare both editions."])
  })

  test("a question repeated as a heading keeps its heading and scroll index", async () => {
    const { blocks } = await extractPage("heading-repeat")
    expect(blocks[2]).toEqual({
      index: 3,
      kind: "heading",
      level: 2,
      text: "What will happen to the lighthouse after this winter?",
    })
  })

  test("display: contents wrappers, custom elements and table rows keep their content", async () => {
    const { tabId } = await open("contents")
    const extraction = await extract(tabId)
    expect(texts(extraction.blocks).slice(0, 5)).toEqual([
      "Boxless wrapper",
      "First paragraph inside a wrapper that has no box of its own.",
      "Paragraph inside a boxless custom element.",
      "Loose text directly inside a boxless block.",
      "Name | Value | ; Alpha | One | ;",
    ])
    expect(texts(extraction.blocks).join("\n")).not.toContain("stays out")
    expect(extraction.blocks.at(-1)?.text).toBe("Last paragraph.")
    const heading = indexOf(extraction, "A boxless heading")
    expect(extraction.blocks[heading - 1]).toMatchObject({ kind: "heading", level: 2 })
    // A boxless element has no rectangle of its own, so the scroll target must be its text.
    const reply = await scrollTo(tabId, extraction, heading)
    expect(reply.ok && reply.rect.height > 0 && reply.rect.top < reply.viewport.height).toBe(true)
  }, 30_000)

  test("a nested pane reveals its target below its own sticky header", async () => {
    const { page, tabId } = await open("nested-panes")
    await page.emulateMedia({ reducedMotion: "reduce" })
    const extraction = await extract(tabId)
    const reply = await scrollTo(tabId, extraction, indexOf(extraction, "The second reading"))
    expect(reply.ok).toBe(true)
    expect(
      await page.evaluate(() => {
        const outer = document.querySelector("#outer")
        const bar = document.querySelector("#bar")
        const target = document.querySelector("#target")
        if (outer === null || bar === null || target === null) {
          return false
        }
        const rect = target.getBoundingClientRect()
        return (
          rect.top >= bar.getBoundingClientRect().bottom &&
          rect.bottom <= outer.getBoundingClientRect().bottom &&
          document.elementFromPoint(rect.left + 10, rect.top + 1) === target
        )
      })
    ).toBe(true)
  })

  test("scroll-to detects a target hidden before scrolling or removed while settling", async () => {
    const { page, tabId } = await open("stale-scroll")
    await page.bringToFront()
    const extraction = await extract(tabId)
    const target = indexOf(extraction, "The marked entry")
    const range = indexOf(extraction, "The boxed-out entry")
    await page.addStyleTag({ content: "#entries { opacity: 0 }" })
    expect(await scrollTo(tabId, extraction, target)).toEqual({ ok: false, reason: "stale" })
    expect(await scrollTo(tabId, extraction, range)).toEqual({ ok: false, reason: "stale" })
    await page.evaluate(() => document.querySelector("style")?.remove())
    await page.addStyleTag({ content: "#target { visibility: hidden }" })
    expect(await scrollTo(tabId, extraction, target)).toEqual({ ok: false, reason: "stale" })
    await page.evaluate(() => {
      document.querySelector("style")?.remove()
      window.addEventListener("scroll", () => document.querySelector("#target")?.remove(), {
        once: true,
      })
    })
    expect(await scrollTo(tabId, extraction, target)).toEqual({ ok: false, reason: "stale" })
    const { ranges } = await highlightSeenByPage(page)
    expect(ranges).toEqual([])
  }, 30_000)

  test("scroll sync reports the first visual block in a reordered flex layout", async () => {
    const { page, tabId } = await open("reordered")
    await page.bringToFront()
    const extraction = await extract(tabId)
    const seen = viewportBlocksDuring(800)
    await sendToTab(browser.worker, tabId, scrollSyncRequest(true))
    const indices = await seen
    expect(indices.at(-1)).toBe(indexOf(extraction, "Featured reading"))
  })

  test("highlight cleanup preserves the page's own registry entry", async () => {
    const { page, tabId } = await open("highlight-owner")
    const extraction = await extract(tabId)
    const original = await page.evaluateHandle(() => CSS.highlights.get("semantic-explorer"))
    await scrollTo(tabId, extraction, 1)
    const { ranges } = await highlightSeenByPage(page)
    expect(ranges).toHaveLength(1)
    await page.waitForFunction(
      (entry) => CSS.highlights.get("semantic-explorer") === entry,
      original
    )
    const { styled } = await highlightSeenByPage(page)
    expect(styled).toBe(false)
    await scrollTo(tabId, extraction, 1)
    const replacement = await page.evaluateHandle(() => {
      const entry = new Highlight()
      CSS.highlights.set("semantic-explorer", entry)
      return entry
    })
    await pause(1800)
    expect(
      await page.evaluate((entry) => CSS.highlights.get("semantic-explorer") === entry, replacement)
    ).toBe(true)
  }, 10_000)

  test("slug ids and class substrings do not hide headings, sections or paragraphs", async () => {
    const { blocks } = await extractPage("chrome-words")
    expect(lines(blocks)).toEqual([
      "heading1: Style guide",
      "text: Intro paragraph of the guide.",
      "heading2: Comments",
      "text: Write comments that explain why.",
      "heading2: HTTP headers",
      "text: Send only the headers you need.",
      "heading2: Pagination",
      "text: Page through results with a cursor.",
      "heading2: Cookies",
      "text: Set cookies with the Secure attribute.",
      "heading2: Wrapped heading",
      "text: Text after the wrapped heading.",
      "heading2: Related work",
      "text: A paragraph whose class contains a chrome word as a substring.",
      "text: Shared state is kept in one store.",
      "text: Text in a container named comment-article.",
      "list-item: A list item with a chrome class is still an item.",
    ])
  })

  // The page is short and its sidebar carries a large inline script, which must not read as
  // text the rules left out and so trigger the retry that turns them off.
  test("containers named by a whole chrome word are still excluded", async () => {
    const { blocks } = await extractPage("chrome-words")
    expect(texts(blocks).join("\n")).not.toContain("is chrome")
  })

  // The thread is 80 replies under a one-paragraph post: the post is about 1% of the page.
  test("a short post under a long thread is extracted with its replies", async () => {
    const { blocks } = await extractPage("discussion")
    expect(texts(blocks)).toEqual([
      "Thread title",
      `Opening post. ${FILL}`,
      ...paragraphs(80, "Reply"),
    ])
  })

  // Ten paragraphs above fifty comments: the article is a sixth of the page, and stays alone.
  test("an article with a comment section below it keeps only the article", async () => {
    const { blocks } = await extractPage("article-comments")
    expect(texts(blocks)).toEqual(["Article title", ...paragraphs(10)])
  })

  test("an aside that holds most of the page's text is the content", async () => {
    const { blocks } = await extractPage("aside-article")
    expect(texts(blocks)).toEqual(["Title in an aside", ...paragraphs(4)])
  })

  test("a page with text only in a footer and a dialog is extracted with landmarks reduced", async () => {
    const { blocks } = await extractPage("landmarks-only")
    expect(texts(blocks)).toEqual(["Contact the keeper", ...paragraphs(3)])
  })

  test("aria-hidden and inert on the page behind a dialog do not empty the page", async () => {
    const { blocks } = await extractPage("backdrop")
    expect(texts(blocks)).toEqual(["Behind the dialog", ...paragraphs(3)])
  })

  test("inline custom elements stay in their paragraph and adjacent boxes get a space", async () => {
    const { blocks } = await extractPage("inline")
    expect(lines(blocks)).toEqual([
      "heading1: Inline oddities",
      "text: Hello world and more text here.",
      "text: Energy E=mc2 is famous, said Einstein.",
      "text: The HTML spec is long.",
      "text: A custom element displayed as a block is its own block.",
      "text: Posted by John 2 hours ago",
      "text: First line Second line",
      "text: See the note[1][2] for details.",
      "heading2: Part One",
      "code: line one\nline two",
      "code: import { defineConfig } from 'vite'",
      ...paragraphs(2).map((text) => `text: ${text}`),
    ])
  })

  test("short text beside a block is kept unless it labels a code block", async () => {
    const { blocks } = await extractPage("labels")
    expect(texts(blocks)).toEqual([
      "Labels",
      "Warning",
      "Do not do this in production.",
      "今日は良い天気ですね。",
      "次の段落です。これは長い文章です。これは長い文章です。",
      "Hello!",
      "Thanks.",
      "Agreed!",
      "こんにちは！",
      "A longer line of text here.",
      "const answer = 42",
      ...paragraphs(2),
    ])
  })

  test("button headings keep their text, invisible-only blocks vanish, short repeats stay", async () => {
    const { blocks } = await extractPage("headings")
    expect(lines(blocks)).toEqual([
      "heading1: Questions",
      "heading3: What is it?",
      "text: It is a ledger kept by a lighthouse keeper.",
      "heading3: How much is it?",
      "text: It costs nothing to read.",
      "heading2: Entries",
      "list-item: Yes",
      "list-item: Yes",
      "list-item: No",
      "code: x = 1",
      "code: x = 1",
      "text: This sentence is long enough that seeing it twice in a row is an accident.",
      ...paragraphs(2).map((text) => `text: ${text}`),
    ])
  })

  // The "See also" list is all links and goes. Its heading stays here, because the closing
  // paragraphs still sit under it; the bibliography page has the case where nothing is left.
  test("links inside prose are kept unless a short block is nothing but a link", async () => {
    const { blocks } = await extractPage("prose-links")
    expect(texts(blocks)).toEqual([
      "Links in prose",
      ...paragraphs(4),
      "See the full specification of the widget protocol, version two.",
      "Array.prototype.map()",
      "Creates a new array populated with the results of calling a function.",
      "Array.prototype.filter()",
      "Creates a shallow copy of a portion of a given array.",
      "First linked resource",
      "A plain item without a link.",
      "Second linked resource",
      "See also",
      ...paragraphs(2, "Closing paragraph"),
    ])
  })

  test("reference lists go with the headings and labels they leave empty; prose notes stay", async () => {
    const { blocks } = await extractPage("bibliography")
    expect(lines(blocks)).toEqual([
      "heading1: A study of lamps",
      ...paragraphs(3).map((text) => `text: ${text}`),
      "heading2: Notes",
      "text: [1] The first note is a sentence of prose about the lamp oil and where it was bought.",
      "text: [2] The second note is prose too, and mentions The Keeper's Manual only in passing.",
      // Nothing under it was dropped (its content is hidden), so it is not an emptied heading.
      "heading2: Collapsed section",
      "heading2: Afterword",
      "text: A closing paragraph after the back matter.",
      "quote: The light must not go out.",
      "quote: The keepers' motto",
    ])
  })

  test("a page that is nothing but citations keeps them", async () => {
    const { blocks } = await extractPage("citations-only")
    expect(blocks.map((block) => block.kind)).toEqual([
      "heading",
      "list-item",
      "list-item",
      "list-item",
      "list-item",
    ])
    expect(blocks[1]?.text.startsWith("Bamber, J.; Oppenheimer, M. (2019).")).toBe(true)
  })

  test("a page header that holds the only h1 is content", async () => {
    const { blocks } = await extractPage("title-header")
    expect(lines(blocks)).toEqual([
      "heading1: My article title",
      "text: By Someone, 2026",
      ...paragraphs(4).map((text) => `text: ${text}`),
    ])
  })

  test("narrowing to the body keeps the title and standfirst directly above it", async () => {
    const { blocks } = await extractPage("title-descent")
    expect(texts(blocks)).toEqual(["Post title", "Short standfirst.", ...paragraphs(8)])
  })

  test("one long paragraph does not become the whole page", async () => {
    const { blocks } = await extractPage("single-paragraph")
    expect(blocks.length).toBe(3)
    expect(blocks[0]).toMatchObject({ kind: "heading", level: 2, text: "Note" })
    expect(blocks[2]?.text).toBe("Short closing line.")
  })

  test("hidden permalinks, table cells and closed details stay out; floats and quote footers stay in", async () => {
    const { blocks } = await extractPage("hidden")
    expect(texts(blocks)).toEqual([
      "Hidden bits",
      "Install",
      "Install it with the package manager.",
      "Usage",
      "Use it from the command line.",
      "A paragraph with visible words.",
      "Name | ; Alpha | ;",
      "Spoiler",
      "Open summary",
      "Shown loose text.",
      "Shown paragraph.",
      "Floated label text",
      "Quoted paragraph.",
      "Attribution line",
      ...paragraphs(2),
    ])
  })

  test("form controls named after DOM properties change neither extraction nor scrolling", async () => {
    const { tabId } = await open("clobber")
    const extraction = await extract(tabId)
    const twin = await extractPage("clobber-twin")
    expect(extraction.blocks).toEqual(twin.blocks)
    expect(extraction.blocks.length).toBe(41)
    const reply = await scrollTo(tabId, extraction, 12)
    expect(reply.ok && reply.rect.top >= 0 && reply.rect.top < 100).toBe(true)
  }, 30_000)
})

describe("message handling", () => {
  test("deeply nested heading and paragraph text survives extraction", async () => {
    const { blocks } = await extractPage("deep-dom")
    expect(lines(blocks)).toEqual([
      "heading1: Heading inside and outside.",
      "text: Paragraph inside and outside.",
    ])
  }, 30_000)

  test("named forms leave document metadata, block targets and sync usable", async () => {
    const { tabId } = await open("document-names")
    const result = await extract(tabId)
    expect(result.title).toBe("Field observations")
    expect(result.lang).toBe("en")
    expect(texts(result.blocks)).toEqual(["Field observations", "The station opens at dawn."])
    expect(await scrollTo(tabId, result, 2)).toMatchObject({ ok: true })
    expect(await sendToTab(browser.worker, tabId, scrollSyncRequest(true))).toEqual({
      enabled: true,
    })
    expect(await sendToTab(browser.worker, tabId, scrollSyncRequest(false))).toEqual({
      enabled: false,
    })
  })

  test("a throw while extracting is answered with a typed failure", async () => {
    const { tabId } = await open("tall")
    await runInContentWorld(tabId, "clock")
    expect(await extract(tabId)).toEqual(
      expect.objectContaining({ failed: true, message: "sabotaged clock" })
    )
  })

  test("a rejection after the scroll is answered with a typed failure", async () => {
    const { tabId } = await open("tall")
    const extraction = await extract(tabId)
    await runInContentWorld(tabId, "highlights")
    expect(await scrollTo(tabId, extraction, 40)).toEqual(
      expect.objectContaining({ failed: true, message: "sabotaged highlights" })
    )
  }, 30_000)

  test("scroll-to over more than a hundred thousand blocks still replies", async () => {
    const { tabId } = await open("huge")
    const extraction = await extract(tabId)
    expect(extraction.blocks.length).toBe(120_001)
    const reply = await sendToTab(
      browser.worker,
      tabId,
      scrollToRequest(1, extraction.blocks.length, extraction.fingerprint)
    )
    expect(reply.ok).toBe(true)
  }, 60_000)
})

describe("scroll to a block on a page that changes", () => {
  test("a changed extraction supersedes a scroll still settling against the old blocks", async () => {
    const { page, tabId } = await open("reextract")
    await page.bringToFront()
    await page.emulateMedia({ reducedMotion: "no-preference" })
    const old = await extract(tabId)
    const click = scrollTo(tabId, old, indexOf(old, "Dawn"))
    await page.waitForFunction(() => document.title === "Updated")
    const updated = await extract(tabId)
    expect(updated.fingerprint).not.toBe(old.fingerprint)
    expect(await click).toEqual({ ok: false, reason: "stale" })
    const { ranges } = await highlightSeenByPage(page)
    expect(ranges).toEqual([])
  }, 30_000)

  test("a re-rendered target is reported stale and the page does not move", async () => {
    const { page, tabId } = await open("tall")
    const extraction = await extract(tabId)
    await page.evaluate(() => {
      window.scrollTo(0, 3000)
      const main = document.querySelector("main")
      if (main !== null) {
        const markup = main.innerHTML
        main.innerHTML = markup
      }
    })
    expect(await scrollTo(tabId, extraction, 41)).toEqual({ ok: false, reason: "stale" })
    expect(await page.evaluate(() => window.scrollY)).toBe(3000)
  }, 30_000)

  test("a target hidden after extraction is reported stale", async () => {
    const { page, tabId } = await open("tall")
    const extraction = await extract(tabId)
    await page.addStyleTag({ content: "#p40 { display: none; }" })
    expect(await scrollTo(tabId, extraction, 41)).toEqual({ ok: false, reason: "stale" })
  }, 30_000)

  test("loose text that was removed is reported stale", async () => {
    const { page, tabId } = await open("loose")
    const extraction = await extract(tabId)
    const index = indexOf(extraction, "Loose paragraph 40.")
    await page.evaluate(() => {
      const loose = [...(document.querySelector("#text")?.childNodes ?? [])].filter(
        (node) => node instanceof Text && node.data.includes("Loose paragraph 40.")
      )
      for (const node of loose) {
        node.remove()
      }
    })
    expect(await scrollTo(tabId, extraction, index)).toEqual({ ok: false, reason: "stale" })
    expect(await scrollTo(tabId, extraction, index + 5)).toMatchObject({ ok: true })
  }, 30_000)

  test.each([
    ["lazy", "Paragraph 25.", "#p25"],
    ["content-visibility", "Section 30", "#s30"],
  ] as const)(
    "%s: the block is on screen after layout shifts under the scroll",
    async (name, start, selector) => {
      const { page, tabId } = await open(name)
      await page.bringToFront()
      const extraction = await extract(tabId)
      const reply = await scrollTo(tabId, extraction, indexOf(extraction, start))
      const top = await topOf(page, selector)
      const viewportHeight = page.viewportSize()?.height ?? 0
      expect({ ok: reply.ok, top: top >= 0 && top < viewportHeight / 2 }).toEqual({
        ok: true,
        top: true,
      })
      expect(reply.ok && Math.abs(reply.rect.top - top) < 2).toBe(true)
    },
    30_000
  )

  test("of two overlapping requests the later wins the position and the highlight", async () => {
    const { page, tabId } = await open("tall")
    await page.bringToFront()
    const extraction = await extract(tabId)
    const replies = await browser.worker.evaluate(
      async ([id, fingerprint]) => {
        const send = (index: number): Promise<{ readonly ok: boolean }> =>
          chrome.tabs.sendMessage(
            id,
            { end: index, fingerprint, start: index, type: "content/scroll-to" },
            { frameId: 0 }
          )
        const first = send(11)
        const { promise, resolve } = Promise.withResolvers<null>()
        setTimeout(() => resolve(null), 120)
        await promise
        return await Promise.all([first, send(71)])
      },
      [tabId, extraction.fingerprint] as const
    )
    expect(replies.map((reply) => reply.ok)).toEqual([true, true])
    const top = await topOf(page, "#p70")
    expect(top >= 0 && top < 100).toBe(true)
    const highlight = await highlightSeenByPage(page)
    expect(highlight.ranges).toEqual(["Paragraph 70. "])
  }, 30_000)

  test("the highlight is styled again after the page replaces its adopted stylesheets", async () => {
    const { page, tabId } = await open("tall")
    await page.bringToFront()
    const extraction = await extract(tabId)
    await scrollTo(tabId, extraction, 5)
    await page.evaluate(() => {
      document.adoptedStyleSheets = [new CSSStyleSheet()]
    })
    await scrollTo(tabId, extraction, 9)
    expect(await highlightSeenByPage(page)).toEqual({ ranges: ["Paragraph 8. T"], styled: true })
  }, 30_000)
})

describe("scroll sync on awkward pages", () => {
  test("in an inner scroll container it reports the block at the container's top", async () => {
    const { page, tabId } = await open("inner-scroller")
    await page.bringToFront()
    await extract(tabId)
    await sendToTab(browser.worker, tabId, scrollSyncRequest(true))
    await pause(300)
    const reported: (number | undefined)[] = []
    await inSequence([20, 40, 60], async (paragraph) => {
      const seen = viewportBlocksDuring(600)
      await page.evaluate((number) => {
        const pane = document.querySelector("#pane")
        const target = document.querySelector(`#p${number}`)
        if (pane !== null && target !== null) {
          pane.scrollTop += target.getBoundingClientRect().top - pane.getBoundingClientRect().top
        }
      }, paragraph)
      const indices = await seen
      reported.push(indices.at(-1))
    })
    // Block 1 is the heading, so paragraph n is block n + 1.
    expect(reported).toEqual([21, 41, 61])
  }, 30_000)

  test("it goes quiet when the page re-renders the extracted blocks", async () => {
    const { page, tabId } = await open("tall")
    await page.bringToFront()
    await extract(tabId)
    await sendToTab(browser.worker, tabId, scrollSyncRequest(true))
    await pause(300)
    // Sync works on this page until the re-render, so the silence afterwards is the re-render's.
    const before = viewportBlocksDuring(600)
    await page.evaluate(() => {
      window.scrollTo(0, 800)
    })
    const reported = await before
    expect(reported.length).toBeGreaterThan(0)
    await page.evaluate(() => {
      const main = document.querySelector("main")
      if (main !== null) {
        const markup = main.innerHTML
        main.innerHTML = markup
      }
    })
    await pause(300)
    const seen = viewportBlocksDuring(600)
    await page.evaluate(() => {
      window.scrollTo(0, 1500)
    })
    expect(await seen).toEqual([])
  }, 30_000)

  test("a page without blocks reports no viewport block", async () => {
    const { page, tabId } = await open("empty")
    await page.bringToFront()
    const extraction = await extract(tabId)
    expect(extraction.blocks).toEqual([])
    const seen = viewportBlocksDuring(800)
    await sendToTab(browser.worker, tabId, scrollSyncRequest(true))
    await page.evaluate(() => {
      window.scrollTo(0, 1500)
    })
    expect(await seen).toEqual([])
  }, 30_000)
})

describe("reading semantic markup", () => {
  test("a data table inside a layout table retains its own block and visible cells", async () => {
    const { blocks } = await extractPage("table-boundaries")
    expect(lines(blocks)).toEqual([
      "heading1: Keeper's ledger",
      "text: These are the weekly totals.",
      "table: Week | ; Six | ;",
      "text: The final week is provisional.",
    ])
  })

  test("code keeps both boundaries of a displayed block beside raw text", async () => {
    const { blocks } = await extractPage("code-lines")
    expect(lines(blocks)).toEqual([
      "code: first\nsecond\nthird",
      "code: before\nmiddle\nafterwards\nend",
    ])
  })

  test("join controls preserve an emoji and the spelling of a code literal", async () => {
    const { blocks } = await extractPage("joined-text")
    expect(lines(blocks)).toEqual([
      "text: Astronaut: 👩\u200D🚀",
      'code: const label = "می\u200Cروم"',
    ])
  })

  test("inline navigation and hidden breaks leave the surrounding word intact", async () => {
    const { blocks } = await extractPage("inline-regions")
    expect(texts(blocks)).toEqual(["Station log", "Northbound.", "Last entry."])
  })

  test("a responsive title image contributes its alt text", async () => {
    const { blocks } = await extractPage("picture-title")
    expect(texts(blocks)).toEqual(["A map of the cape", "These shores freeze in winter."])
  })

  test("ARIA headings use their declared level or the default level of two", async () => {
    const { blocks } = await extractPage("aria-headings")
    expect(lines(blocks)).toEqual([
      "heading3: Opening hours",
      "text: We open at noon.",
      "heading2: Directions",
      "text: Enter from the west.",
      "heading4: Accessibility",
      "text: The entrance is step-free.",
    ])
  })
})

test("transparent prose disappears and partially opaque prose stays", async () => {
  const { blocks } = await extractPage("opacity")
  expect(texts(blocks)).toEqual(["Current edition", "Visible entry.", "Faint entry."])
})

test("code labels only suppress a loose word adjacent to the code", async () => {
  const { blocks } = await extractPage("distant-code")
  expect(texts(blocks)).toEqual([
    "Warning",
    "Read this before proceeding.",
    "start()",
    "More instructions follow.",
    "Caution",
    "Review the example below.",
    "run",
  ])
})

/** The path and query of an image block's address, or "none" when the block has no address. */
const addressOf = (src: string | undefined): string => {
  const url = src === undefined ? undefined : new URL(src)
  return url === undefined ? "none" : url.pathname + url.search
}

describe("images and links", () => {
  test("content images become blocks in place; decoration, icons and teasers do not", async () => {
    const { blocks } = await extractPage("images")
    expect(lines(blocks).filter((line) => !line.startsWith("text: Filler"))).toEqual([
      "heading1: A page with pictures",
      `text: Paragraph 1. ${FILL}`,
      "image: Figure 1. Oil used each year, from the ledger. — Bar chart of lamp oil used per year",
      `text: Paragraph 2. ${FILL}`,
      // The caption and the alt text say the same thing, so it is said once.
      "image: The lighthouse at dusk.",
      "image: (image)",
      "text: Text before a picture",
      "image: A picture in the middle of a paragraph",
      "text: and text after it.",
      "heading2: A heading drawn as a picture",
      `text: Paragraph 3. ${FILL}`,
      "image: A thumbnail that opens its full-size file",
      "image: A picture element",
      "image: An image a script will load later",
      // The browser draws a broken image as its alt text, and so it is read; an address that
      // cannot even be parsed must not stop the page from being read at all.
      "text: A picture whose address cannot be read",
      // Text in a figure that is not its figcaption stays a block of its own.
      "image: A figure captioned by a div",
      "text: A caption that is not a figcaption.",
      "image: The left plate",
      "image: The right plate",
      "text: Two plates side by side.",
      "text: Text with an inline icon stays one paragraph.",
      // Too small on screen to be a picture, so it is read as its alt text, as before.
      "text: A large photograph shown small",
      // "icon" inside another word does not make it one.
      "image: A silicon wafer",
      // A figure around a quotation is not a picture.
      "quote: The light must not go out.",
      "text: The keepers' motto",
      "image: The last figure. — A lazy picture far down the page",
      "text: Last paragraph.",
    ])
  })

  test("an image block carries a fetchable address and only image blocks do", async () => {
    const { blocks } = await extractPage("images")
    const sources = blocks.flatMap((block) =>
      block.kind === "image" ? [addressOf(block.src)] : []
    )
    expect(sources).toEqual([
      "/edge/chart.svg",
      "/edge/photo.svg",
      "/edge/photo.svg?bare",
      "/edge/chart.svg?inline",
      "/edge/photo.svg?thumb",
      // The browser chose the <picture>'s source over the <img>'s own.
      "/edge/chart.svg?picture-source",
      // The placeholder in `src` is passed over for the lazy loader's `data-src`.
      "/edge/photo.svg?deferred",
      "/edge/photo.svg?div-caption",
      "/edge/photo.svg?left",
      "/edge/chart.svg?right",
      "/edge/photo.svg?silicon",
      "/edge/photo.svg?lazy",
    ])
    expect(blocks.filter((block) => block.kind !== "image" && block.src !== undefined)).toEqual([])
    expect(blocks.filter((block) => block.kind === "image" && block.links !== undefined)).toEqual(
      []
    )
  })

  test("scrolling to an image block lands on the figure", async () => {
    const { page, tabId } = await open("images")
    await page.bringToFront()
    const extraction = await extract(tabId)
    await page.evaluate(() => {
      window.scrollTo(0, 2000)
    })
    const reply = await scrollTo(tabId, extraction, indexOf(extraction, "Figure 1."))
    const top = await topOf(page, "#figure-chart")
    expect({ ok: reply.ok, top: top >= 0 && top < 100 }).toEqual({ ok: true, top: true })
  }, 30_000)

  test("blocks and fingerprint hold while lazy images load and the page narrows", async () => {
    const { page, tabId } = await open("images")
    await page.bringToFront()
    const before = await extract(tabId)
    await page.evaluate(() => {
      window.scrollTo(0, document.documentElement.scrollHeight)
    })
    await page.waitForFunction(() => {
      const lazy = document.querySelector("#lazy")
      return lazy instanceof HTMLImageElement && lazy.complete && lazy.naturalWidth > 0
    })
    // The side panel takes about this much of the window when it opens.
    await page.setViewportSize({ height: 720, width: 880 })
    await page.evaluate(() => {
      window.scrollTo(0, 0)
    })
    const after = await extract(tabId)
    expect(after.fingerprint).toBe(before.fingerprint)
    expect(lines(after.blocks)).toEqual(lines(before.blocks))
  }, 30_000)

  test("the page hands over a loaded image scaled down, or says why it cannot", async () => {
    const { page, tabId } = await open("images")
    await page.evaluate((foreignPicture) => {
      document.querySelector("h1")?.insertAdjacentHTML(
        "afterend",
        `<figure><img id="wide" src="wide.svg" width="600" height="400" alt="A very wide picture"></figure>
         <figure><img id="foreign" src="${foreignPicture}" width="400" height="300" alt="A picture from another site"></figure>`
      )
    }, new URL("picture.svg", foreign.url).href)
    await page.waitForFunction(() =>
      [...document.querySelectorAll("#wide, #foreign")].every(
        (image) => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0
      )
    )
    const extraction = await extract(tabId)
    const ask = (start: string, fingerprint = extraction.fingerprint) =>
      sendToTab(browser.worker, tabId, imageRequest(indexOf(extraction, start), fingerprint))

    // wide.svg is 3000 by 2000; the longest side comes down to 1024.
    const wide = await ask("A very wide picture")
    expect(wide).toMatchObject({ height: 683, ok: true, width: 1024 })
    expect(wide.ok && wide.dataURL.startsWith("data:image/jpeg;base64,")).toBe(true)
    expect(wide.ok && wide.dataURL.length > 2000).toBe(true)
    expect(await ask("Figure 1.")).toMatchObject({ height: 600, ok: true, width: 800 })

    expect(await ask("A picture from another site")).toEqual({ ok: false, reason: "tainted" })
    // The lazy figure at the end of the page has not been scrolled to.
    expect(await ask("The last figure.")).toEqual({ ok: false, reason: "not-loaded" })
    expect(await ask("Paragraph 1.")).toEqual({ ok: false, reason: "not-image" })
    expect(await ask("Figure 1.", "another-extraction")).toEqual({ ok: false, reason: "stale" })
    expect(
      await sendToTab(
        browser.worker,
        tabId,
        imageRequest(extraction.blocks.length + 1, extraction.fingerprint)
      )
    ).toEqual({ ok: false, reason: "out-of-range" })
  }, 30_000)

  test("a gallery yields at most forty image blocks", async () => {
    const { blocks } = await extractPage("gallery")
    const images = blocks.filter((block) => block.kind === "image")
    expect(images.length).toBe(40)
    expect(images.at(-1)?.text).toBe("Plate 40. — Gallery picture 40")
    expect(blocks.at(-1)?.text).toBe("Last paragraph.")
  })

  test("each block carries the web links in its text, at most six, without duplicates", async () => {
    const extraction = await extractPage("block-links")
    const { origin } = new URL(extraction.url)
    expect(extraction.blocks.map((block) => [block.kind, block.links ?? null])).toEqual([
      ["heading", [{ href: "https://example.org/blocks", text: "blocks" }]],
      [
        "text",
        [
          { href: "https://example.org/ledger?page=2#entry", text: "a ledger" },
          { href: `${origin}/almanac`, text: "the almanac" },
        ],
      ],
      ["text", null],
      [
        "list-item",
        ["first", "second", "third", "fourth", "fifth", "sixth"].map((text, position) => ({
          href: `https://example.org/${position + 1}`,
          text,
        })),
      ],
      ["table", [{ href: "https://example.org/alpha", text: "the alpha report" }]],
      // A block that sits wholly inside a link carries that link, its text cut to a label's length.
      [
        "text",
        [
          {
            href: "https://example.org/card",
            text: "A card that is one link from edge to edge, with enough words in it that nobody would take it for a button or a menu entr",
          },
        ],
      ],
      ["text", null],
    ])
  })
})
