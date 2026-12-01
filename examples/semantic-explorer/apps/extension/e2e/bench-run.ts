/**
 * One benchmark run: outline a fixture from a simulated toolbar click and read the panel's
 * performance marks, optionally zoom one movement to Compact and revisit the cached outline.
 * Also the settings and browser plumbing the benchmark's sections share.
 */
import type { Page } from "playwright"

import type { ExtensionBrowser, LaunchOptions } from "./browser"
import { inSequence, launchExtension } from "./browser"
import type { FixtureServer } from "./fixture-server"
import type { Mark } from "./panel"
import {
  apiRequestCount,
  clickToolbar,
  failOnError,
  findMark,
  isNumber,
  markEpoch,
  modelRequestCount,
  openPanel,
  openSettings,
  openTab,
  readMarks,
  readMovementRows,
  signInLive,
  until,
  waitForMark,
  waitForOutline,
  waitForStatus,
} from "./panel"

/** The fixtures the benchmark outlines. */
export type Fixture = string

/** Live pages the benchmark knows by a short name. Off by default: they need the network. */
const LIVE_PAGES = new Map([["taste", "https://www.paulgraham.com/taste.html"]])

/** The local fixture names. */
export const LOCAL_FIXTURES = ["essay", "wikipedia", "docs"] as const

/** True for a local fixture name, a live page's short name, or an http(s) URL. */
export const isFixture = (value: string): value is Fixture =>
  LOCAL_FIXTURES.some((name) => name === value) ||
  LIVE_PAGES.has(value) ||
  /^https?:\/\//u.test(value)

// The page to open for `fixture`, with `query` added so each run can have its own URL.
const fixtureURL = (server: FixtureServer, fixture: Fixture, query: string): string => {
  const base = LIVE_PAGES.get(fixture) ?? (/^https?:\/\//u.test(fixture) ? fixture : undefined)
  const url = new URL(base ?? `${fixture}.html`, server.baseURL)
  for (const [key, value] of new URLSearchParams(query)) {
    url.searchParams.set(key, value)
  }
  return url.href
}

/** What one run can measure, in milliseconds. */
export type MetricName =
  /** Content script, DOM to blocks. */
  | "extraction"
  /** Arrival of the chunk that completes the first heading line to that row painted. */
  | "streamOverhead"
  /** Toolbar click to the first outline row painted. */
  | "firstRow"
  /** Toolbar click to every row having its heading and final range. */
  | "headings"
  /** Toolbar click to the whole outline, every gist included, painted. */
  | "complete"
  /** Zoom click to the first compact paragraph painted. */
  | "compactFirst"
  /** First compact request sent to the movement's retelling complete. */
  | "compactComplete"
  /** Panel page start to the cached outline painted, on a revisit. */
  | "revisit"

/** Everything one run measured, plus what it cost. */
export type RunResult = {
  readonly metrics: Partial<Record<MetricName, number>>
  /** Model requests the run sent, the revisit's included. */
  readonly requests: number
  /** Requests of any kind to the API during the cached revisit; must be 0. */
  readonly revisitRequests: number
  readonly maxInFlight: number
  readonly movements: number
  readonly windows: number
  readonly inputTokens: number
  readonly outputTokens: number
}

/** Which movement to zoom to Compact after the outline, if any. */
export type CompactChoice = "none" | "first" | "longest"

/** How to run one outline. */
export type RunOptions = {
  /** Panel switches, such as `&stream=0`. */
  readonly query?: string
  readonly compact?: CompactChoice
  readonly revisit?: boolean
  /** A fixed URL suffix; by default each run gets its own, so nothing is cached. */
  readonly urlSuffix?: string
}

/** The settings the panel shipped with in this profile, and what each select offers. */
export type SettingsSnapshot = {
  readonly model: string
  readonly effort: string
  readonly tier: string
  readonly models: readonly string[]
  readonly efforts: readonly string[]
  readonly tiers: readonly string[]
}

/** A signed-in browser for the benchmark, with the fixture server it reads from. */
export type BenchContext = {
  readonly browser: ExtensionBrowser
  readonly server: FixtureServer
  /** Gives every run its own page URL, so that no run hits another's cache entry. */
  readonly nextId: () => number
  readonly defaults: SettingsSnapshot
}

const SETTINGS = ["model", "effort", "tier"] as const
type Setting = (typeof SETTINGS)[number]

const selectValue = (panel: Page, setting: Setting): Promise<string> =>
  panel.locator(`[data-osz-setting="${setting}"]`).inputValue()

const optionValues = (panel: Page, setting: Setting): Promise<string[]> =>
  panel
    .locator(`[data-osz-setting="${setting}"] option`)
    .evaluateAll((options) => options.map((option) => option.getAttribute("value") ?? ""))

// Opens a panel on a page of its own, for reading or changing settings, once it has its model list.
const openSettingsPanel = async (context: {
  readonly browser: ExtensionBrowser
  readonly server: FixtureServer
  readonly nextId: () => number
}): Promise<{ readonly panel: Page; readonly close: () => Promise<void> }> => {
  const { page, tabId } = await openTab(
    context.browser,
    new URL(`essay.html?settings=${context.nextId()}`, context.server.baseURL).href
  )
  const panel = await openPanel(context.browser, tabId)
  await waitForStatus(panel, ["idle", "ready"], 30_000)
  await openSettings(panel)
  await panel.locator('[data-osz-setting="model"] option').first().waitFor({ state: "attached" })
  return {
    close: async () => {
      await panel.close()
      await page.close()
    },
    panel,
  }
}

const readSettings = async (panel: Page): Promise<SettingsSnapshot> => {
  const [model, effort, tier, models, efforts, tiers] = await Promise.all([
    selectValue(panel, "model"),
    selectValue(panel, "effort"),
    selectValue(panel, "tier"),
    optionValues(panel, "model"),
    optionValues(panel, "effort"),
    optionValues(panel, "tier"),
  ])
  return { effort, efforts, model, models, tier, tiers }
}

/** The settings to apply: a value per select, each read from that select's own options. */
export type SettingsChoice = Partial<Record<Setting, string>>

/**
 * Applies `choice` through the panel's settings selects (the model first, since changing it
 * changes what the other two offer) and returns what the selects then offer and hold.
 */
export const applySettings = async (
  context: BenchContext,
  choice: SettingsChoice
): Promise<SettingsSnapshot> => {
  const { close, panel } = await openSettingsPanel(context)
  await inSequence(SETTINGS, async (setting) => {
    const value = choice[setting]
    if (value !== undefined && (await selectValue(panel, setting)) !== value) {
      await panel.locator(`[data-osz-setting="${setting}"]`).selectOption(value)
      await waitForStatus(panel, ["idle", "ready"], 30_000)
    }
  })
  const applied = await readSettings(panel)
  await close()
  return applied
}

/** Puts the settings back to what the profile shipped with. */
export const restoreDefaults = async (context: BenchContext): Promise<void> => {
  const { effort, model, tier } = context.defaults
  await applySettings(context, { effort, model, tier })
}

/**
 * Launches a signed-in browser and loads one panel, which fetches the model list a fresh
 * profile has to fetch once. Nothing is timed before that.
 */
export const startBench = async (
  server: FixtureServer,
  launch: LaunchOptions = {}
): Promise<BenchContext> => {
  const browser = await launchExtension(launch)
  if (!(await signInLive(browser))) {
    await browser.close()
    throw new Error(
      "No usable ChatGPT sign-in was found; run `bun e2e/sign-in.ts` from apps/extension to create one."
    )
  }
  let id = 0
  const nextId = (): number => {
    id += 1
    return id
  }
  const { close, panel } = await openSettingsPanel({ browser, nextId, server })
  const defaults = await readSettings(panel)
  await close()
  return { browser, defaults, nextId, server }
}

// Each phase's time from the click, when its mark was left.
const sinceClick = (marks: readonly Mark[], clickedAt: number, name: string): number => {
  const at = findMark(marks, name)?.detail.at
  return isNumber(at) ? at - clickedAt : Number.NaN
}

const detailNumber = (marks: readonly Mark[], name: string, fact: string): number => {
  const value = findMark(marks, name)?.detail[fact]
  return isNumber(value) ? value : Number.NaN
}

const clickTime = (marks: readonly Mark[]): number => {
  const clicked = findMark(marks, "osz:run-start")?.detail.clickedAt
  return isNumber(clicked) ? clicked : markEpoch(marks, "osz:run-start")
}

const pickMovement = async (panel: Page, choice: CompactChoice): Promise<number | undefined> => {
  const rows = await readMovementRows(panel)
  if (choice === "first") {
    return rows[0]?.start
  }
  let [longest] = rows
  for (const row of rows) {
    if (row.end - row.start > (longest?.end ?? 0) - (longest?.start ?? 0)) {
      longest = row
    }
  }
  return longest?.start
}

const zoomToCompact = async (
  panel: Page,
  start: number
): Promise<Partial<Record<MetricName, number>>> => {
  const movement = panel.locator(`[data-osz-row="movement"][data-osz-start="${start}"]`)
  const zoomedAt = Date.now()
  await movement.locator('[data-osz-action="zoom-in"]').click()
  await until(async () => {
    await failOnError(panel)
    const status = await movement
      .locator("[data-osz-compact-status]")
      .getAttribute("data-osz-compact-status")
    if (status === "error") {
      throw new Error(`The compact retelling of the movement at block ${start} failed`)
    }
    return status === "ready"
  }, Date.now() + 300_000)
  await waitForMark(panel, "osz:compact-complete", 30_000)
  const marks = await readMarks(panel)
  return {
    compactComplete:
      markEpoch(marks, "osz:compact-complete") - markEpoch(marks, "osz:compact-request"),
    compactFirst: markEpoch(marks, "osz:compact-first-painted") - zoomedAt,
  }
}

const revisitCached = async (
  context: BenchContext,
  tabId: number,
  query: string
): Promise<{ readonly revisit: number; readonly requests: number }> => {
  const before = apiRequestCount(context.browser)
  const panel = await openPanel(context.browser, tabId, query)
  await waitForMark(panel, "osz:outline-painted", 30_000)
  if ((await panel.getAttribute("main", "data-osz-cache")) !== "hit") {
    throw new Error("The revisit did not find the outline in the cache")
  }
  const painted = findMark(await readMarks(panel), "osz:outline-painted")
  await panel.close()
  return {
    requests: apiRequestCount(context.browser) - before,
    revisit: painted?.sinceOpen ?? Number.NaN,
  }
}

/**
 * Outlines `fixture` from a simulated toolbar click with the panel in the foreground, and reads
 * every metric the run's marks allow. Throws `UsageLimitError` on a usage limit.
 */
export const measureRun = async (
  context: BenchContext,
  fixture: Fixture,
  options: RunOptions = {}
): Promise<RunResult> => {
  const { browser, server } = context
  const query = options.query ?? ""
  const suffix = options.urlSuffix ?? `bench=${context.nextId()}`
  const { page, tabId } = await openTab(browser, fixtureURL(server, fixture, suffix))
  const before = modelRequestCount(browser)
  await clickToolbar(browser.worker, tabId)
  const panel = await openPanel(browser, tabId, query)
  await waitForOutline(panel)
  await waitForMark(panel, "osz:outline-painted", 30_000)
  const marks = await readMarks(panel)
  const clickedAt = clickTime(marks)
  const metrics: Partial<Record<MetricName, number>> = {
    complete: sinceClick(marks, clickedAt, "osz:outline-painted"),
    extraction: detailNumber(marks, "osz:extracted", "durationMs"),
    firstRow: sinceClick(marks, clickedAt, "osz:first-row-painted"),
    headings: sinceClick(marks, clickedAt, "osz:headings-complete"),
  }
  const firstChunk = findMark(marks, "osz:first-row-chunk")
  const firstPainted = findMark(marks, "osz:first-row-painted")
  if (firstChunk !== undefined && firstPainted !== undefined) {
    metrics.streamOverhead =
      markEpoch(marks, "osz:first-row-painted") - markEpoch(marks, "osz:first-row-chunk")
  }
  const compact = options.compact ?? "none"
  const zoomed = compact === "none" ? undefined : await pickMovement(panel, compact)
  if (zoomed !== undefined) {
    Object.assign(metrics, await zoomToCompact(panel, zoomed))
  }
  const maxInFlight = Number(await panel.getAttribute("main", "data-osz-max-in-flight"))
  const shownRows = await readMovementRows(panel)
  const movements = shownRows.length
  await panel.close()
  const revisit = options.revisit === true ? await revisitCached(context, tabId, query) : undefined
  if (revisit !== undefined) {
    metrics.revisit = revisit.revisit
  }
  await page.close()
  return {
    inputTokens: detailNumber(marks, "osz:outline-complete", "inputTokens"),
    maxInFlight,
    metrics,
    movements,
    outputTokens: detailNumber(marks, "osz:outline-complete", "outputTokens"),
    requests: modelRequestCount(browser) - before,
    revisitRequests: revisit?.requests ?? 0,
    windows: detailNumber(marks, "osz:outline-complete", "windows"),
  }
}
