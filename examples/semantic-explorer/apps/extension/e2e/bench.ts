import { writeFile } from "node:fs/promises"
/**
 * The speed benchmark (`just bench`, or `npm run bench` from apps/extension).
 *
 *   --runs <n>          runs per fixture and per side (default 5; levers and tiers use at most 3)
 *   --fixtures <a,b>    fixtures for the metrics table (default essay,wikipedia,docs); also
 *                       "taste" (the live paulgraham.com essay, a two-phase page) or any URL
 *   --only <section>    metrics | tiers | levers | grain (default: metrics, then tiers)
 *   --levers <a,b>      with --only levers, a subset of: grain, model, effort, stream,
 *                       concurrency, windows, tiers
 *   --json <path>       also write every raw run as JSON
 *   --headed            run Chromium with a window (default headless)
 *
 * Every model call spends the signed-in ChatGPT plan's allowance. A usage-limit error stops the
 * benchmark at once. Model, effort and tier are only ever chosen from what the panel's selects
 * offer, by position.
 */
import { parseArgs } from "node:util"

import type { Block } from "@semantic-explorer/outline/block"

import { extractRequest } from "../src/messages"
import type { GrainResult } from "./bench-grain"
import { measureGrain } from "./bench-grain"
import type { BenchContext, Fixture, MetricName, RunOptions, RunResult } from "./bench-run"
import {
  LOCAL_FIXTURES,
  applySettings,
  isFixture,
  measureRun,
  restoreDefaults,
  startBench,
} from "./bench-run"
import { formatMs, median, table, worst } from "./bench-stats"
import { inSequence, injectContentScript, sendToTab } from "./browser"
import { startFixtureServer } from "./fixture-server"
import { UsageLimitError, modelRequestCount, openTab } from "./panel"

const FIXTURES: readonly Fixture[] = LOCAL_FIXTURES
const SECTIONS = ["metrics", "tiers", "levers", "grain"] as const
type Section = (typeof SECTIONS)[number]
const LEVERS = ["grain", "model", "effort", "stream", "concurrency", "windows", "tiers"] as const
type Lever = (typeof LEVERS)[number]

/** The fixture GOAL.md calls long, whose bounds are stricter. */
const LONG_FIXTURE: Fixture = "wikipedia"
const LEVER_RUNS = 3

type Options = {
  readonly runs: number
  readonly fixtures: readonly Fixture[]
  readonly sections: readonly Section[]
  readonly levers: readonly Lever[]
  readonly json: string | undefined
  readonly headed: boolean
}

const isSection = (value: string): value is Section => SECTIONS.some((name) => name === value)
const isLever = (value: string): value is Lever => LEVERS.some((name) => name === value)

const listOf = <T extends string>(
  raw: string | undefined,
  fallback: readonly T[],
  accepts: (value: string) => value is T,
  what: string
): readonly T[] => {
  if (raw === undefined) {
    return fallback
  }
  const values = raw.split(",").map((value) => value.trim())
  const unknown = values.find((value) => !accepts(value))
  if (unknown !== undefined) {
    throw new Error(`Unknown ${what} "${unknown}"`)
  }
  return values.filter(accepts)
}

const parseOptions = (argv: readonly string[]): Options => {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      fixtures: { type: "string" },
      headed: { type: "boolean" },
      json: { type: "string" },
      levers: { type: "string" },
      only: { type: "string" },
      runs: { type: "string" },
    },
  })
  const runs = Number(values.runs ?? "5")
  if (!Number.isInteger(runs) || runs < 1) {
    throw new Error(`--runs must be a positive whole number, not ${values.runs}`)
  }
  return {
    fixtures: listOf(values.fixtures, FIXTURES, isFixture, "fixture"),
    headed: values.headed ?? false,
    json: values.json,
    levers: listOf(values.levers, LEVERS, isLever, "lever"),
    runs,
    sections: listOf(values.only, ["metrics", "tiers"], isSection, "section"),
  }
}

/** Runs `measure` `runs` times in a row and collects the results. */
const repeat = async <T>(runs: number, measure: () => Promise<T>): Promise<T[]> => {
  const results: T[] = []
  await inSequence(
    Array.from({ length: runs }, (_, run) => run),
    async () => {
      results.push(await measure())
    }
  )
  return results
}

const values = (results: readonly RunResult[], metric: MetricName): number[] =>
  results.flatMap((result) => {
    const value = result.metrics[metric]
    return value === undefined || Number.isNaN(value) ? [] : [value]
  })

const p50 = (results: readonly RunResult[], metric: MetricName): number =>
  median(values(results, metric))

// ---- Metrics ---------------------------------------------------------------------------------

const METRIC_ROWS: readonly (readonly [MetricName, string])[] = [
  ["extraction", "Extraction (DOM to blocks)"],
  ["streamOverhead", "Stream overhead (heading chunk to row painted)"],
  ["firstRow", "Click to first outline row painted"],
  ["headings", "Click to every heading and range"],
  ["complete", "Click to complete outline painted"],
  ["compactFirst", "Zoom to first compact paragraph painted"],
  ["revisit", "Cached revisit: panel open to outline painted"],
]

type Bound = { readonly name: string; readonly measured: string; readonly holds: boolean }

const boundsFor = (results: ReadonlyMap<Fixture, readonly RunResult[]>): Bound[] => {
  const bounds: Bound[] = []
  const long = results.get(LONG_FIXTURE)
  if (long !== undefined) {
    const extraction = p50(long, "extraction")
    bounds.push({
      holds: extraction <= 30,
      measured: `${extraction.toFixed(1)} ms`,
      name: `Extraction p50 <= 30 ms on ${LONG_FIXTURE}`,
    })
    const first = p50(long, "firstRow")
    const complete = p50(long, "complete")
    bounds.push({
      holds: first <= complete / 2,
      measured: `${formatMs(first)} of ${formatMs(complete)} ms`,
      name: `First row p50 <= half of complete p50 on ${LONG_FIXTURE}`,
    })
  }
  for (const [fixture, runs] of results) {
    const overhead = p50(runs, "streamOverhead")
    bounds.push({
      holds: overhead <= 50,
      measured: `${overhead.toFixed(1)} ms`,
      name: `Stream overhead p50 <= 50 ms on ${fixture}`,
    })
    const revisit = p50(runs, "revisit")
    const offline = runs.every((run) => run.revisitRequests === 0)
    bounds.push({
      holds: revisit <= 150 && offline,
      measured: `${formatMs(revisit)} ms, ${offline ? "no" : "some"} API requests`,
      name: `Cached revisit p50 <= 150 ms with no network on ${fixture}`,
    })
  }
  return bounds
}

const printMetrics = (results: ReadonlyMap<Fixture, readonly RunResult[]>): void => {
  const fixtures = [...results.keys()]
  const header = ["Metric (ms)", ...fixtures.flatMap((fixture) => [`${fixture} p50`, "worst"])]
  const rows = METRIC_ROWS.map(([metric, label]) => [
    label,
    ...fixtures.flatMap((fixture) => {
      const runs = results.get(fixture) ?? []
      return [formatMs(p50(runs, metric)), formatMs(worst(values(runs, metric)))]
    }),
  ])
  console.log(table(header, rows))
  const facts = fixtures.map((fixture) => {
    const runs = results.get(fixture) ?? []
    const [first] = runs
    const requests = runs.map((run) => run.requests).join("/")
    return (
      `${fixture}: ${runs.length} runs, ${first?.movements ?? 0} movements, ` +
      `${first?.windows ?? 0} windows, at most ${Math.max(...runs.map((run) => run.maxInFlight))} ` +
      `requests in flight, ${requests} model requests per run`
    )
  })
  console.log(facts.join("\n"))
}

const runMetrics = async (
  context: BenchContext,
  options: Options
): Promise<{ results: Map<Fixture, RunResult[]>; bounds: Bound[] }> => {
  const results = new Map<Fixture, RunResult[]>()
  await inSequence(options.fixtures, async (fixture) => {
    console.log(`metrics: ${fixture} x ${options.runs}`)
    results.set(
      fixture,
      await repeat(options.runs, () =>
        measureRun(context, fixture, { compact: "first", revisit: true })
      )
    )
  })
  printMetrics(results)
  const bounds = boundsFor(results)
  console.log(
    table(
      ["Bound", "Measured", "Holds"],
      bounds.map((bound) => [bound.name, bound.measured, bound.holds ? "yes" : "NO"])
    )
  )
  return { bounds, results }
}

const firstModel = (context: BenchContext): string => {
  const [model] = context.defaults.models
  if (model === undefined) {
    throw new Error("The account lists no models")
  }
  return model
}

// ---- Tiers -----------------------------------------------------------------------------------

type TierResult = {
  readonly tier: string
  readonly fixture: Fixture
  readonly runs: readonly RunResult[]
}

const runTiers = async (
  context: BenchContext,
  fixtures: readonly Fixture[],
  runs: number
): Promise<TierResult[]> => {
  const tiered = await applySettings(context, { model: firstModel(context) })
  const results: TierResult[] = []
  await inSequence(tiered.tiers, async (tier) => {
    await applySettings(context, { tier })
    await inSequence(fixtures, async (fixture) => {
      console.log(`tiers: ${tier === "" ? "default" : tier} on ${fixture} x ${runs}`)
      results.push({ fixture, runs: await repeat(runs, () => measureRun(context, fixture)), tier })
    })
  })
  await restoreDefaults(context)
  console.log(
    table(
      ["Tier", "Fixture", "First row p50", "worst", "Headings p50", "Complete p50", "worst"],
      results.map(({ fixture, runs: measured, tier }) => [
        tier === "" ? "default" : tier,
        fixture,
        formatMs(p50(measured, "firstRow")),
        formatMs(worst(values(measured, "firstRow"))),
        formatMs(p50(measured, "headings")),
        formatMs(p50(measured, "complete")),
        formatMs(worst(values(measured, "complete"))),
      ])
    )
  )
  return results
}

// ---- Levers ----------------------------------------------------------------------------------

/** One side of a lever: what was measured, summarized. */
type LeverSide = {
  readonly lever: Lever | "cache"
  readonly fixture: Fixture
  readonly side: string
  readonly runs: readonly RunResult[]
  /** A metric the lever is about, besides first row and complete. */
  readonly focus?: MetricName
}

const leverRow = (side: LeverSide): string[] => [
  side.lever,
  side.fixture,
  side.side,
  String(side.runs.length),
  formatMs(p50(side.runs, "firstRow")),
  formatMs(p50(side.runs, "headings")),
  formatMs(p50(side.runs, "complete")),
  side.focus === undefined ? "" : `${side.focus} ${formatMs(p50(side.runs, side.focus))}`,
  formatMs(median(side.runs.map((run) => run.inputTokens))),
  formatMs(median(side.runs.map((run) => run.outputTokens))),
]

const sideOf = async (
  context: BenchContext,
  lever: Lever,
  fixture: Fixture,
  side: string,
  run: RunOptions,
  focus?: MetricName
): Promise<LeverSide> => {
  console.log(`levers: ${lever} on ${fixture}, ${side} x ${LEVER_RUNS}`)
  const runs = await repeat(LEVER_RUNS, () => measureRun(context, fixture, run))
  return focus === undefined
    ? { fixture, lever, runs, side }
    : { fixture, focus, lever, runs, side }
}

const modelLever = async (context: BenchContext): Promise<LeverSide[]> => {
  const names = ["first listed model", "second listed model", "third listed model"]
  const sides: LeverSide[] = []
  await inSequence(context.defaults.models.slice(0, 3), async (model) => {
    const position = context.defaults.models.indexOf(model)
    await applySettings(context, { model })
    // The first model's runs also revisit their cached outline, for the cache lever.
    sides.push(
      await sideOf(context, "model", "essay", names[position] ?? `model ${position + 1}`, {
        revisit: position === 0,
      })
    )
  })
  await restoreDefaults(context)
  const [first] = sides
  if (first !== undefined) {
    sides.push({ ...first, focus: "revisit", lever: "cache", side: "miss vs hit (revisit)" })
  }
  return sides
}

const effortLever = async (context: BenchContext): Promise<LeverSide[]> => {
  const offered = await applySettings(context, { model: firstModel(context) })
  const sides: LeverSide[] = []
  await inSequence(offered.efforts.slice(0, 2), async (effort) => {
    await applySettings(context, { effort })
    sides.push(await sideOf(context, "effort", "essay", `effort "${effort}"`, {}))
  })
  await restoreDefaults(context)
  return sides
}

const switchLever = async (
  context: BenchContext,
  lever: Lever,
  fixture: Fixture,
  sides: readonly (readonly [string, string])[],
  run: RunOptions = {},
  focus?: MetricName
): Promise<LeverSide[]> => {
  const measured: LeverSide[] = []
  await inSequence(sides, async ([label, query]) => {
    measured.push(await sideOf(context, lever, fixture, label, { ...run, query }, focus))
  })
  return measured
}

const essayBlocks = async (context: BenchContext): Promise<readonly Block[]> => {
  const { page, tabId } = await openTab(
    context.browser,
    new URL(`essay.html?grain=${context.nextId()}`, context.server.baseURL).href
  )
  await injectContentScript(context.browser.worker, tabId)
  const { blocks } = await sendToTab(context.browser.worker, tabId, extractRequest())
  await page.close()
  return blocks
}

const grainRow = (label: string, calls: GrainResult["block"], count: number): string[] => [
  label,
  String(count),
  String(Math.round(median(calls.map((call) => call.inputChars)))),
  String(Math.round(median(calls.map((call) => call.inputTokens)))),
  formatMs(median(calls.map((call) => call.firstRowMs))),
  formatMs(median(calls.map((call) => call.totalMs))),
  String(Math.round(median(calls.map((call) => call.outputTokens)))),
]

const printGrain = (grain: GrainResult): void => {
  console.log(
    table(
      [
        "Grain (essay, one call)",
        "Units",
        "Input chars",
        "Input tokens",
        "First row p50",
        "Total p50",
        "Output tokens",
      ],
      [
        grainRow("blocks", grain.block, grain.blockCount),
        grainRow("sentences", grain.sentence, grain.sentenceCount),
      ]
    )
  )
}

type LeverReport = { readonly sides: LeverSide[]; grain?: GrainResult; tiers?: TierResult[] }

const runLevers = async (context: BenchContext, options: Options): Promise<LeverReport> => {
  const report: LeverReport = { sides: [] }
  // Cheapest and most decisive first, so a usage limit stops the expensive ones.
  await inSequence(options.levers, async (lever) => {
    switch (lever) {
      case "grain": {
        console.log(`levers: grain on essay, ${LEVER_RUNS} calls per side`)
        report.grain = await measureGrain(await essayBlocks(context), LEVER_RUNS)
        printGrain(report.grain)
        break
      }
      case "model": {
        report.sides.push(...(await modelLever(context)))
        break
      }
      case "effort": {
        report.sides.push(...(await effortLever(context)))
        break
      }
      case "stream": {
        report.sides.push(
          ...(await switchLever(context, "stream", "docs", [
            ["line streaming", "&stream=1"],
            ["wait for whole response", "&stream=0"],
          ]))
        )
        break
      }
      case "concurrency": {
        report.sides.push(
          ...(await switchLever(
            context,
            "concurrency",
            "docs",
            [
              ["8 in flight", "&concurrency=8"],
              ["1 in flight (sequential)", "&concurrency=1"],
            ],
            { compact: "longest" },
            "compactComplete"
          ))
        )
        break
      }
      case "windows": {
        await inSequence(["docs", LONG_FIXTURE] as const, async (fixture) => {
          report.sides.push(
            ...(await switchLever(context, "windows", fixture, [
              ["up to 8 windows", "&windows=8"],
              ["one window", "&windows=1"],
            ]))
          )
        })
        break
      }
      case "tiers": {
        report.tiers = await runTiers(context, ["essay", "docs"], LEVER_RUNS)
        break
      }
      default: {
        throw new Error(`Unhandled lever ${lever satisfies never}`)
      }
    }
  })
  if (report.sides.length > 0) {
    console.log(
      table(
        [
          "Lever",
          "Fixture",
          "Side",
          "Runs",
          "First row p50",
          "Headings p50",
          "Complete p50",
          "Focus p50",
          "In tok",
          "Out tok",
        ],
        report.sides.map(leverRow)
      )
    )
  }
  return report
}

// ---- Main ------------------------------------------------------------------------------------

/** Everything a run of the benchmark measured, as written by --json. */
type BenchOutput = {
  readonly defaults: Omit<BenchContext["defaults"], "models"> & { readonly models: number }
  metrics?: Partial<Record<Fixture, RunResult[]>>
  bounds?: Bound[]
  tiers?: TierResult[]
  levers?: LeverReport
  grain?: GrainResult
  modelRequests?: number
}

const main = async (): Promise<number> => {
  const options = parseOptions(process.argv.slice(2))
  const server = await startFixtureServer()
  const context = await startBench(server, { headless: !options.headed })
  const { defaults } = context
  console.log(
    `bench: ${options.headed ? "headed" : "headless"} Chromium; defaults are model ` +
      `#${defaults.models.indexOf(defaults.model) + 1} of ${defaults.models.length}, effort ` +
      `"${defaults.effort}", tier "${defaults.tier === "" ? "default" : defaults.tier}"`
  )
  const output: BenchOutput = { defaults: { ...defaults, models: defaults.models.length } }
  let failed = false
  try {
    await inSequence(options.sections, async (section) => {
      if (section === "metrics") {
        const { bounds, results } = await runMetrics(context, options)
        output.metrics = Object.fromEntries(results)
        output.bounds = bounds
        failed ||= bounds.some((bound) => !bound.holds)
      } else if (section === "tiers") {
        output.tiers = await runTiers(
          context,
          ["essay", "docs"],
          Math.min(options.runs, LEVER_RUNS)
        )
      } else if (section === "levers") {
        output.levers = await runLevers(context, options)
      } else {
        const grain = await measureGrain(await essayBlocks(context), LEVER_RUNS)
        printGrain(grain)
        output.grain = grain
      }
    })
  } catch (error) {
    if (error instanceof UsageLimitError) {
      console.error(`bench: ${error.message}`)
    }
    throw error
  } finally {
    // The grain lever calls the model from here, not from the browser.
    const elsewhere =
      (output.levers?.grain?.block.length ?? 0) * 2 + (output.grain?.block.length ?? 0) * 2
    const requests = modelRequestCount(context.browser) + elsewhere
    console.log(`bench: ${requests} model requests in this run`)
    output.modelRequests = requests
    if (options.json !== undefined) {
      await writeFile(options.json, JSON.stringify(output, null, 2))
    }
    await context.browser.close()
    await server.stop()
  }
  return failed ? 1 : 0
}

process.exitCode = await main()
