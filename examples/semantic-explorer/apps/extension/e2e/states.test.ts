import type { Page } from "playwright"
/**
 * R7 in a browser: the panel's signed-out, empty-page and restricted-page states each show their
 * own message and control, and the panel page throws nothing and logs no error while showing them.
 * No model calls: requests anywhere but the fixture server are aborted, and the signed-in states
 * use made-up credentials, which the page states outrank.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest"

import type { ExtensionBrowser } from "./browser"
import { launchExtension } from "./browser"
import type { FixtureServer } from "./fixture-server"
import { startFixtureServer } from "./fixture-server"
import {
  modelRequestCount,
  openTab,
  openWatchedPanel,
  signInFake,
  until,
  openSettings,
  waitForStatus,
} from "./panel"

let server: FixtureServer
let browser: ExtensionBrowser

beforeAll(async () => {
  server = await startFixtureServer()
  browser = await launchExtension({ allowedOrigins: [new URL(server.baseURL).origin] })
}, 60_000)

afterAll(async () => {
  await browser.close()
  await server.stop()
})

const fixtureURL = (name: string): string => new URL(name, server.baseURL).href

// The test aborts every request that is not to the fixture server, including the panel's model
// list fetch, and Chromium logs each aborted request as a console error. Those lines are the
// test's doing; anything else is the panel's.
const ABORTED_BY_TEST = "console: Failed to load resource: net::ERR_FAILED"
const panelErrors = (errors: readonly string[]): string[] =>
  errors.filter((error) => error !== ABORTED_BY_TEST)

// The panel's message, without the text of its controls.
/**
 * The panel's type as the reader sees it: the computed size (px) and family of its root element,
 * which every rem-based size scales from and every element inherits its family from.
 */
const typeOf = (panel: Page): Promise<{ readonly size: number; readonly family: string }> =>
  panel.evaluate(() => {
    const style = getComputedStyle(document.documentElement)
    return { family: style.fontFamily, size: Number(style.fontSize.replace("px", "")) }
  })

// Sets a settings control, whether it is a select or a text or number field.
const setSetting = async (panel: Page, setting: string, value: string): Promise<void> => {
  const control = panel.locator(`[data-osz-setting="${setting}"]`)
  const tag = await control.evaluate((element) => element.localName)
  if (tag === "select") {
    await control.selectOption(value)
    return
  }
  // Text and number fields save as you type.
  await control.fill(value)
}

const noticeText = (panel: Page): Promise<string> =>
  panel
    .locator("section.notice p")
    .allTextContents()
    .then((texts) => texts.join(" "))

describe("signed out", () => {
  test("says to sign in, offers the control and shows no outline", async () => {
    const { page, tabId } = await openTab(browser, fixtureURL("essay.html?signed-out"))
    const { errors, panel } = await openWatchedPanel(browser, tabId)
    expect(await waitForStatus(panel, ["signed-out"])).toBe("signed-out")
    expect(await noticeText(panel)).toContain("Sign in with ChatGPT to outline pages")
    expect(await panel.locator('[data-osz-action="sign-in"]').isVisible()).toBe(true)
    expect(await panel.locator('[data-osz-row="movement"]').count()).toBe(0)
    expect(panelErrors(errors)).toEqual([])
    await panel.close()
    await page.close()
  }, 30_000)
})

describe("signed in", () => {
  beforeAll(async () => {
    await signInFake(browser)
  })

  test("a page with no text says so and offers to try again", async () => {
    const { page, tabId } = await openTab(browser, fixtureURL("essay.html?empty"))
    await page.evaluate(() => document.body.replaceChildren())
    const { errors, panel } = await openWatchedPanel(browser, tabId)
    expect(await waitForStatus(panel, ["empty"])).toBe("empty")
    expect(await noticeText(panel)).toContain("This page has no text to outline.")
    expect(await panel.locator('[data-osz-action="retry"]').isVisible()).toBe(true)
    expect(await panel.locator('[data-osz-row="movement"]').count()).toBe(0)
    expect(panelErrors(errors)).toEqual([])
    await panel.close()
    await page.close()
  }, 30_000)

  test("a browser page says it cannot be read", async () => {
    const tabId = await browser.worker.evaluate(async () => {
      const tab = await chrome.tabs.create({ active: false, url: "chrome://version" })
      return tab.id
    })
    if (tabId === undefined) {
      throw new Error("The restricted tab has no id")
    }
    const { errors, panel } = await openWatchedPanel(browser, tabId)
    expect(await waitForStatus(panel, ["restricted"])).toBe("restricted")
    expect(await noticeText(panel)).toContain("This page cannot be read.")
    expect(await panel.locator('[data-osz-action="outline"]').count()).toBe(0)
    expect(await panel.locator('[data-osz-row="movement"]').count()).toBe(0)
    expect(panelErrors(errors)).toEqual([])
    await panel.close()
  }, 30_000)

  test("font size and font family change the panel's type and survive a reload", async () => {
    const { page, tabId } = await openTab(browser, fixtureURL("essay.html?fonts"))
    const { errors, panel } = await openWatchedPanel(browser, tabId)
    // The settings are a screen opened from the top bar; the panel's status does not matter.
    await openSettings(panel)
    await panel.locator('[data-osz-setting="font-size"]').waitFor({ timeout: 30_000 })
    // The default size is 17 px; the setting takes 14 to 28.
    const initial = await typeOf(panel)
    expect(initial.size).toBe(17)
    const size = 21
    const family = "Georgia"
    await setSetting(panel, "font-size", String(size))
    // A family of the reader's own is typed under Custom, which shows the field.
    await setSetting(panel, "font-preset", "custom")
    await setSetting(panel, "font-family", family)
    await until(async () => {
      const now = await typeOf(panel)
      return now.size === size && now.family.includes(family)
    }, Date.now() + 5000)
    await panel.reload()
    await until(async () => {
      const now = await typeOf(panel)
      return now.size === size && now.family.includes(family)
    }, Date.now() + 5000)
    // A family that is no preset reopens as Custom, with the field showing it.
    await openSettings(panel)
    expect(await panel.locator('[data-osz-setting="font-preset"]').inputValue()).toBe("custom")
    expect(await panel.locator('[data-osz-setting="font-family"]').inputValue()).toBe(family)
    expect(panelErrors(errors)).toEqual([])
    await panel.close()
    await page.close()
  }, 30_000)

  test("settings are a screen of their own, and Escape and Back return to the panel", async () => {
    const { page, tabId } = await openTab(browser, fixtureURL("essay.html?settings-screen"))
    const { errors, panel } = await openWatchedPanel(browser, tabId)
    const open = panel.locator('[data-osz-action="settings"]')
    const screen = panel.locator("#settings")
    await openSettings(panel)
    expect(await open.getAttribute("aria-expanded")).toBe("true")
    expect(await screen.getAttribute("aria-hidden")).toBe("false")
    // The outline under the screen keeps its place and cannot be reached.
    expect(await panel.locator("[inert] .bar").count()).toBe(1)
    await panel.keyboard.press("Escape")
    await until(
      async () => (await open.getAttribute("aria-expanded")) === "false",
      Date.now() + 5000
    )
    expect(await panel.locator("[inert]").count()).toBe(0)
    // Focus goes back to the control that opened the screen.
    expect(
      await panel.evaluate(() => {
        const active = document.activeElement
        return active instanceof HTMLElement ? active.dataset.oszAction : undefined
      })
    ).toBe("settings")

    await openSettings(panel)
    await panel.locator('[data-osz-action="settings-close"]').click()
    await until(
      async () => (await open.getAttribute("aria-expanded")) === "false",
      Date.now() + 5000
    )
    expect(panelErrors(errors)).toEqual([])
    await panel.close()
    await page.close()
  }, 30_000)

  test("none of these called the model", () => {
    expect(modelRequestCount(browser)).toBe(0)
  })
})
