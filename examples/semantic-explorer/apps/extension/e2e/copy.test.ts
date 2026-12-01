import { COMPACT_TASK_INSTRUCTIONS } from "@semantic-explorer/outline/compact-prompt"
import { EXPLORE_TASK_INSTRUCTIONS } from "@semantic-explorer/outline/explore-prompt"
import { GIST_TASK_INSTRUCTIONS } from "@semantic-explorer/outline/gist-prompt"
import type { Page } from "playwright"
/**
 * Copying a node of the outline as Markdown, offline: every model request is answered here with a
 * small canned answer, so the test spends nothing.
 *
 * 1. A section's copy button copies the section, its points and the explore bullets under a
 *    point, all loaded but folded away, and shows its check and says "Copied".
 * 2. Cmd/Ctrl+C on the focused page title copies the whole page as a document.
 * 3. Copying asks the model for nothing.
 *
 * The panel is opened as a tab page, as in every suite here, not in a real side panel.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest"

import type { ExtensionBrowser } from "./browser"
import { launchExtension } from "./browser"
import type { FixtureServer } from "./fixture-server"
import { startFixtureServer } from "./fixture-server"
import {
  API_ORIGIN,
  clickToolbar,
  closeSection,
  modelRequestCount,
  openExplore,
  openPanel,
  openSection,
  openTab,
  requestsOfKind,
  RESPONSES_URL,
  sectionAt,
  signInFake,
  waitForOutline,
} from "./panel"

let server: FixtureServer
let browser: ExtensionBrowser

const sse = (text: string): string =>
  [
    { delta: text, type: "response.output_text.delta" },
    { response: { usage: { input_tokens: 1, output_tokens: 1 } }, type: "response.completed" },
  ]
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join("")

const EXPLORED = [
  "- Hume argued that taste can be right or wrong. [Of the Standard of Taste](https://en.wikipedia.org/wiki/Of_the_Standard_of_Taste)",
  "- Rams listed what makes design good. [Ten Principles](https://www.vitsoe.com/us/about/good-design)",
]

type RequestBody = {
  readonly instructions?: string
  // The essay has no images, so every request's input is text alone.
  readonly input?: readonly { readonly content?: string }[]
}

const inputOf = (body: RequestBody): string => body.input?.[0]?.content ?? ""

const contentBlocksInRange = (input: string, start: number, end: number): string[] => {
  const matches = [...input.matchAll(/^\[(?<index>\d+)\] /gmu)].map((match) =>
    Number(match.groups?.index)
  )
  return [...new Set(matches)].flatMap((index) =>
    index >= start && index <= end ? [String(index)] : []
  )
}

// One section per outline window with its gist inline, one point per block, two web bullets.
const cannedAnswer = (body: RequestBody): string => {
  const input = inputOf(body)
  const asked = /Outline blocks (?<start>\d+)\.\.(?<end>\d+)/u.exec(input)?.groups
  if (asked !== undefined) {
    const pageLine = JSON.stringify(body).includes("Begin with the page line.")
      ? "page: An essay on taste.\n"
      : ""
    const gist = input.includes("gist:") ? "gist: Taste can be learned.\n" : ""
    return `${pageLine}## ${asked.start}..${asked.end} · On taste\n${gist}`
  }
  if (input.includes(GIST_TASK_INSTRUCTIONS)) {
    return "Taste can be learned.\n"
  }
  if (input.includes(EXPLORE_TASK_INSTRUCTIONS)) {
    return `${EXPLORED.join("\n")}\n`
  }
  if (input.includes(COMPACT_TASK_INSTRUCTIONS)) {
    const range = /Blocks: (?<start>\d+)(?:\.\.(?<end>\d+))?/u.exec(input)?.groups
    const start = Number(range?.start ?? 1)
    const end = Number(range?.end ?? start)
    const blocks = contentBlocksInRange(input, start, end)
    return `${blocks
      .slice(0, 3)
      .map((index) => `[${index}] The point drawn from block ${index}.`)
      .join("\n")}\n`
  }
  return "\n"
}

beforeAll(async () => {
  server = await startFixtureServer()
  browser = await launchExtension({ allowedOrigins: [new URL(server.baseURL).origin] })
  // Registered after the launch's catch-all, so these win over its abort.
  await browser.context.route(`${API_ORIGIN}/v1/models`, (route) =>
    route.fulfill({
      body: JSON.stringify({
        models: [{ display_name: "Model One", slug: "model-one", visibility: "list" }],
      }),
      contentType: "application/json",
    })
  )
  await browser.context.route(RESPONSES_URL, (route) =>
    route.fulfill({
      body: sse(cannedAnswer(route.request().postDataJSON())),
      contentType: "text/event-stream",
    })
  )
  await signInFake(browser)
}, 60_000)

afterAll(async () => {
  await browser.close()
  await server.stop()
})

// Chromium grants no clipboard-read permission to an extension's origin, so the test can't read
// the clipboard back. It records instead what reached it: the text `writeText` accepted (the real
// call still runs, and a rejection records nothing), and the text a `copy` event carried away.
const recordCopies = (panel: Page): Promise<void> =>
  panel.evaluate(() => {
    const write = navigator.clipboard.writeText.bind(navigator.clipboard)
    navigator.clipboard.writeText = async (text) => {
      await write(text)
      document.documentElement.dataset.copied = text
    }
    // After the panel's own listener, on the way out of the document.
    window.addEventListener("copy", (event) => {
      if (event.defaultPrevented) {
        document.documentElement.dataset.copied = event.clipboardData?.getData("text/plain") ?? ""
      }
    })
  })

const lastCopied = (panel: Page): Promise<string> =>
  panel.evaluate(() => document.documentElement.dataset.copied ?? "")

describe("copy as Markdown", () => {
  let panel: Page
  let start = 0

  beforeAll(async () => {
    const { tabId } = await openTab(browser, new URL("essay.html", server.baseURL).href)
    await clickToolbar(browser.worker, tabId)
    panel = await openPanel(browser, tabId, "&cache=0&windows=1")
    await waitForOutline(panel, 30_000)
    start = Number(
      await panel.locator('[data-osz-row="movement"]').first().getAttribute("data-osz-start")
    )
    const points = await openSection(panel, start, 30_000)
    await openExplore(panel, points[0]?.path ?? "", 30_000)
    // Folded away, but loaded: still copied.
    await closeSection(panel, start)
    await recordCopies(panel)
  }, 90_000)

  test("a section's button copies it with its points and their explore bullets", async () => {
    const requests = modelRequestCount(browser)
    const line = sectionAt(panel, start).locator(":scope > div").first()
    const button = line.locator('[data-osz-action="copy"]')
    await line.hover()
    await button.click()
    await panel.waitForFunction(() => document.documentElement.dataset.copied !== undefined)
    // A long section's points come in parts, each with points of its own.
    const copied = await lastCopied(panel)
    const [heading, point, ...rest] = copied.split("\n")
    expect(heading).toBe("- **On taste**: Taste can be learned.")
    expect(point).toMatch(/^ {2}- The point drawn from block \d+\.$/u)
    expect(rest.slice(0, 2)).toEqual(EXPLORED.map((bullet) => `    ${bullet}`))
    expect(rest.length).toBeGreaterThan(2)
    for (const other of rest.slice(2)) {
      expect(other).toMatch(/^ {2}- The point drawn from block \d+\.$/u)
    }
    expect(await button.getAttribute("data-copied")).toBe("")
    expect(await panel.locator("output").textContent()).toBe("Copied")
    // The check goes after a moment.
    await panel.waitForFunction(
      () => document.querySelector('[data-osz-action="copy"][data-copied]') === null,
      undefined,
      { timeout: 3000 }
    )
    expect(modelRequestCount(browser)).toBe(requests)
  })

  test("Cmd or Ctrl+C on the focused page title copies the whole page", async () => {
    const requests = modelRequestCount(browser)
    await panel.locator('[data-osz-current="true"] [data-osz-part="title"]').focus()
    await panel.keyboard.press("ControlOrMeta+KeyC")
    const text = await lastCopied(panel)
    expect(text.startsWith("# [")).toBe(true)
    expect(
      await panel
        .locator('[data-osz-current="true"] [data-osz-action="copy"]')
        .first()
        .getAttribute("data-copied")
    ).toBe("")
    expect(text).toContain("\n\nAn essay on taste.\n\n- **On taste**: Taste can be learned.\n")
    expect(text).toContain("    - Rams listed what makes design good.")
    expect(modelRequestCount(browser)).toBe(requests)
  })

  test("copying a page expands unloaded sections without web search, header beats copy z-index, and scroll shows top heading", async () => {
    const { tabId } = await openTab(browser, new URL("essay.html?copy-expand", server.baseURL).href)
    await clickToolbar(browser.worker, tabId)
    const fresh = await openPanel(browser, tabId, "&cache=0&windows=1")
    await waitForOutline(fresh, 30_000)
    await recordCopies(fresh)

    // Header z-index sits above row copy buttons.
    const layers = await fresh.evaluate(() => {
      const header = document.querySelector(".bar")
      const copy = document.querySelector('[data-osz-action="copy"]')?.parentElement
      return {
        copy: copy === null || copy === undefined ? 0 : Number(getComputedStyle(copy).zIndex),
        header: header === null ? 0 : Number(getComputedStyle(header).zIndex),
      }
    })
    expect(layers.header).toBeGreaterThan(layers.copy)
    expect(await fresh.locator('[data-osz-action="regenerate"]').count()).toBe(0)

    // Clicking copy on the page node expands the unloaded section and copies its points without web search.
    const pointsBefore = await requestsOfKind(fresh, "points")
    expect(pointsBefore.length).toBe(0)
    const pageLine = fresh.locator('[data-osz-current="true"] > div').first()
    await pageLine.hover()
    await pageLine.locator('[data-osz-action="copy"]').click()
    await fresh.waitForFunction(() => document.documentElement.dataset.copied !== undefined, null, {
      timeout: 30_000,
    })
    const copied = await lastCopied(fresh)
    expect(copied).toContain(
      "- **On taste**: Taste can be learned.\n  - The point drawn from block"
    )
    expect(copied).not.toContain("Rams listed")
    const pointsAfter = await requestsOfKind(fresh, "points")
    const exploresAfter = await requestsOfKind(fresh, "explore")
    expect(pointsAfter.length).toBeGreaterThan(0)
    expect(exploresAfter.length).toBe(0)

    // Scroll down past the root title and verify the top-most bolded heading appears in the header.
    await fresh.setViewportSize({ height: 220, width: 420 })
    await fresh.waitForFunction(() => document.documentElement.scrollHeight > 360)
    await fresh.evaluate(() => window.scrollTo(0, 140))
    await fresh.waitForFunction(
      () =>
        (document.querySelector('[data-osz-part="scroll-heading"]')?.textContent?.trim() ?? "") !==
        "",
      null,
      { timeout: 5000 }
    )
    const headerText = await fresh.locator('[data-osz-part="scroll-heading"]').textContent()
    expect(headerText?.trim().length).toBeGreaterThan(0)
    await fresh.close()
  }, 60_000)
})
