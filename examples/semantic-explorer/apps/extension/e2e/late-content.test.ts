import type { Page } from "playwright"
/**
 * A click's outline waits for content that is not there yet: a bot check that passes by loading
 * the page again or by replacing itself in place, an app shell that renders its article seconds
 * after load, and a page that is simply short. Free: model calls are answered with canned text by
 * the test, and every other request off the fixture server is aborted.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest"

import { extractRequest } from "../src/messages"
import type { ExtensionBrowser } from "./browser"
import { injectContentScript, launchExtension, sendToTab } from "./browser"
import type { FixtureServer } from "./fixture-server"
import { startFixtureServer } from "./fixture-server"
import {
  API_ORIGIN,
  RESPONSES_URL,
  clickToolbar,
  openTab,
  openWatchedPanel,
  signInFake,
  waitForStatus,
} from "./panel"

let server: FixtureServer
let browser: ExtensionBrowser
// The input text of every outline request since the test began.
const outlines: string[] = []

// A canned answer in the model's streaming format.
const streamed = (text: string): string =>
  [
    { delta: text, type: "response.output_text.delta" },
    { response: { usage: { input_tokens: 1, output_tokens: 1 } }, type: "response.completed" },
  ]
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join("")

const OUTLINE_ASK = /Outline blocks (?<start>\d+)\.\.(?<end>\d+) in about/u

// One section over the whole asked range, with its gist inline when the instructions ask for it.
const cannedAnswer = (body: string): string => {
  const asked = OUTLINE_ASK.exec(body)?.groups
  if (asked === undefined) {
    return "A canned gist.\n"
  }
  outlines.push(body)
  const page = body.includes("Begin with the page line.") ? "page: A canned page line.\n" : ""
  const gist = body.includes("gist:") ? "gist: A canned gist.\n" : ""
  return `${page}## ${asked.start}..${asked.end} · Canned heading\n${gist}`
}

beforeAll(async () => {
  server = await startFixtureServer()
  browser = await launchExtension({ allowedOrigins: [new URL(server.baseURL).origin] })
  await signInFake(browser)
  // Routes added later run first, so these answer before the launch's catch-all aborts them.
  await browser.context.route(`${API_ORIGIN}/v1/models`, (route) =>
    route.fulfill({ json: { models: [{ slug: "canned-model", visibility: "list" }] } })
  )
  await browser.context.route(RESPONSES_URL, (route) =>
    route.fulfill({
      // The raw JSON body: the input's text is in it, escaped, whatever form the input takes.
      body: streamed(cannedAnswer(route.request().postData() ?? "")),
      contentType: "text/event-stream",
    })
  )
}, 60_000)

afterAll(async () => {
  await browser.close()
  await server.stop()
})

beforeEach(() => {
  outlines.length = 0
})

const fixtureURL = (name: string): string => new URL(`late/${name}`, server.baseURL).href

// What the panel says under the page's node.
const noticeText = (panel: Page): Promise<string> =>
  panel
    .locator("section p")
    .allTextContents()
    .then((texts) => texts.join(" "))

// Article text the check and the shell stand in front of, and text only the check shows.
const ARTICLE = "Long before steam"
const CHECK = "Performing security verification"

// What a fresh extraction of `url` says about its readiness.
const readinessAt = async (url: string): Promise<string> => {
  const { page, tabId } = await openTab(browser, url)
  await injectContentScript(browser.worker, tabId)
  const { readiness } = await sendToTab(browser.worker, tabId, extractRequest())
  await page.close()
  return readiness
}

// Clicks the toolbar on `url`, opens the panel, and returns it with the tab.
const clickOn = async (url: string) => {
  const tab = await openTab(browser, url)
  await clickToolbar(browser.worker, tab.tabId)
  const { errors, panel } = await openWatchedPanel(browser, tab.tabId)
  return { ...tab, errors, panel }
}

// The panel's own errors, without the console lines Chromium writes for requests the test aborts.
const panelErrors = (errors: readonly string[]): string[] =>
  errors.filter((error) => !error.includes("Failed to load resource"))

describe("what extraction says about a page that is not its content yet", () => {
  test("a check page is a check, a spinning shell and a short page are thin, an article with a captcha form is ready", async () => {
    expect(await readinessAt(fixtureURL("challenge.html?delay=60000&detect"))).toBe("challenge")
    expect(await readinessAt(fixtureURL("hydrate.html?delay=60000&detect"))).toBe("thin")
    expect(await readinessAt(fixtureURL("short.html?detect"))).toBe("thin")
    expect(await readinessAt(fixtureURL("captcha-form.html?detect"))).toBe("ready")
  }, 30_000)
})

describe("a click's outline waits for the content", () => {
  test("a check that loads the page again: waits, then outlines the article once", async () => {
    const { errors, page, panel } = await clickOn(fixtureURL("challenge.html?delay=5000"))
    expect(await waitForStatus(panel, ["waiting"])).toBe("waiting")
    expect(await noticeText(panel)).toContain("Waiting for the site’s check to pass")
    expect(await panel.locator('[data-osz-action="stop"]').isVisible()).toBe(true)
    expect(outlines).toEqual([])
    expect(await waitForStatus(panel, ["ready"], 30_000)).toBe("ready")
    expect(outlines.length).toBe(1)
    expect(outlines[0]).toContain(ARTICLE)
    expect(outlines[0]).not.toContain(CHECK)
    expect(panelErrors(errors)).toEqual([])
    await panel.close()
    await page.close()
  }, 60_000)

  test("a check that replaces itself in place, with no new document: the same", async () => {
    const { errors, page, panel } = await clickOn(fixtureURL("challenge.html?delay=4000&swap"))
    expect(await waitForStatus(panel, ["waiting"])).toBe("waiting")
    expect(await waitForStatus(panel, ["ready"], 30_000)).toBe("ready")
    expect(outlines.length).toBe(1)
    expect(outlines[0]).toContain(ARTICLE)
    expect(outlines[0]).not.toContain(CHECK)
    expect(panelErrors(errors)).toEqual([])
    await panel.close()
    await page.close()
  }, 60_000)

  test("a shell that renders its article seconds after load: waits, then outlines the article", async () => {
    const { errors, page, panel } = await clickOn(fixtureURL("hydrate.html?delay=4000"))
    expect(await waitForStatus(panel, ["waiting"])).toBe("waiting")
    expect(await noticeText(panel)).toContain("Waiting for the page to load")
    expect(await waitForStatus(panel, ["ready"], 30_000)).toBe("ready")
    expect(outlines.length).toBe(1)
    expect(outlines[0]).toContain(ARTICLE)
    expect(panelErrors(errors)).toEqual([])
    await panel.close()
    await page.close()
  }, 60_000)

  test("a page that is simply short is outlined as it is, after a moment", async () => {
    const started = Date.now()
    const { errors, page, panel } = await clickOn(fixtureURL("short.html"))
    expect(await waitForStatus(panel, ["ready"], 15_000)).toBe("ready")
    // About the page going quiet (1.5 s) on top of opening the panel; nowhere near the bound.
    expect(Date.now() - started).toBeLessThan(8000)
    expect(outlines.length).toBe(1)
    expect(outlines[0]).toContain("Opening hours")
    expect(panelErrors(errors)).toEqual([])
    await panel.close()
    await page.close()
  }, 30_000)

  test("Stop ends the wait: the check is shown as it is and nothing is outlined", async () => {
    const { errors, page, panel } = await clickOn(fixtureURL("challenge.html?delay=60000&stop"))
    expect(await waitForStatus(panel, ["waiting"])).toBe("waiting")
    await panel.locator('[data-osz-action="stop"]').click()
    expect(await waitForStatus(panel, ["idle"])).toBe("idle")
    expect(outlines).toEqual([])
    expect(panelErrors(errors)).toEqual([])
    await panel.close()
    await page.close()
  }, 30_000)
})
