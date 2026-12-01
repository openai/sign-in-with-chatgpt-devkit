import { setTimeout as sleep } from "node:timers/promises"

import { failure } from "@semantic-explorer/chatgpt/errors"
import type { Block } from "@semantic-explorer/outline/block"
import { planCompactParts } from "@semantic-explorer/outline/compact-parts"
import { COMPACT_TASK_INSTRUCTIONS } from "@semantic-explorer/outline/compact-prompt"
import { EXPLORE_TASK_INSTRUCTIONS } from "@semantic-explorer/outline/explore-prompt"
import { GIST_TASK_INSTRUCTIONS } from "@semantic-explorer/outline/gist-prompt"
import type { Movement } from "@semantic-explorer/outline/movement"
import { SHARED_CONTEXT } from "@semantic-explorer/outline/prompt-context"
import { RELATED_TASK_INSTRUCTIONS } from "@semantic-explorer/outline/related-prompt"
import { verifyOutline } from "@semantic-explorer/outline/verify"
import { DEFAULT_WINDOW_PLAN, planWindows } from "@semantic-explorer/outline/windows"
import { describe, expect, test } from "vitest"

import { createPageCache } from "../cache/page-cache"
import { MAX_CONCURRENT_EXPLORES } from "../pipeline/explore-bullet"
import type { FrameScheduler } from "../pipeline/frame-batcher"
import type { ImageLoaderDeps } from "../pipeline/image-loader"
import { createLimiter } from "../pipeline/limiter"
import { createScriptedStream } from "../pipeline/scripted-stream"
import type { ScriptedCall } from "../pipeline/scripted-stream"
import { createMemoryArea } from "../storage/memory-area"
import type { CompactState } from "./compact-rows"
import type { MarkFacts, MarkName, Marks } from "./marks"
import { movementOfRow } from "./outline-rows"
import { createPageSession } from "./page-session"
import { panelStatus } from "./status"
import { createPanelStore } from "./store"
import type { PanelStore } from "./store"
import { MAX_CONCURRENT_REQUESTS } from "./switches"

const KEY = {
  accountId: "account-a",
  fingerprint: "f",
  model: "model-a",
  promptVersion: "v1",
  url: "https://example.com/",
}

const words = (count: number, word: string): string =>
  Array.from({ length: count }, (_, position) => `${word}${position}`).join(" ")

// A page of `sections` headed sections, long enough that the planner gives each few its own window.
const sectionedPage = (sections: number): Block[] =>
  Array.from({ length: sections }, (_, section) => [
    { kind: "heading", level: 2, text: `Section ${section + 1}` } as const,
    ...Array.from({ length: 3 }, () => ({
      kind: "text" as const,
      level: 0,
      text: words(250, `s${section}w`),
    })),
  ])
    .flat()
    .map((block, position) => ({ ...block, index: position + 1 }))

const movementsOver = (blocks: readonly Block[], count: number): Movement[] => {
  const size = Math.floor(blocks.length / count)
  return Array.from({ length: count }, (_, position) => ({
    gist: `Gist ${position + 1}.`,
    heading: `Movement ${position + 1}`,
    id: position + 1,
    range: {
      end: position === count - 1 ? blocks.length : (position + 1) * size,
      start: position * size + 1,
    },
  }))
}

// A page with no headings, which the planner never splits.
const plainPage = (paragraphs: number): Block[] =>
  Array.from({ length: paragraphs }, (_, position) => ({
    index: position + 1,
    kind: "text",
    level: 0,
    text: words(120, `p${position}w`),
  }))

const run = (tasks: (() => void)[]): void => {
  for (const task of tasks) {
    task()
  }
}

const createManualFrames = () => {
  let frameTasks: (() => void)[] = []
  let macrotasks: (() => void)[] = []
  const scheduler: FrameScheduler = {
    frame: (task) => frameTasks.push(task),
    macrotask: (task) => macrotasks.push(task),
  }
  const paint = (): void => {
    const due = frameTasks
    frameTasks = []
    run(due)
  }
  const afterPaint = (): void => {
    const after = macrotasks
    macrotasks = []
    run(after)
  }
  const runFrame = (): void => {
    paint()
    afterPaint()
  }
  return { afterPaint, paint, runFrame, scheduler }
}

// Lets what a scripted call sent travel through the stream and the parser.
const settle = (): Promise<void> => sleep(0)

// Every place a section could start: a reader who opens each section the moment it is on screen.
const EVERY_SECTION: ReadonlySet<number> = new Set(Array.from({ length: 400 }, (_, at) => at + 1))

const RANGE = /Outline blocks (?<start>\d+)\.\.(?<end>\d+)/u

type Span = { readonly start: number; readonly end: number }

const windowOf = (call: ScriptedCall): Span => {
  const found = RANGE.exec(call.request.input)?.groups
  return { end: Number(found?.end), start: Number(found?.start) }
}

// A cached outline with nothing else cached for it.
const NO_EXTRAS = { compact: {}, explore: {}, gist: "", related: null, revision: "" }

const SECTION = /Section: (?<name>\w+)/u

const isGist = (call: ScriptedCall): boolean =>
  call.request.instructions === SHARED_CONTEXT &&
  call.request.input.includes(GIST_TASK_INSTRUCTIONS)

const PART = /Part: blocks (?<start>\d+)/u

// The first block of the part a compact call was asked to retell.
const partStartOf = (call: ScriptedCall): number =>
  Number(PART.exec(call.request.input)?.groups?.start)

const isCompact = (call: ScriptedCall): boolean =>
  call.request.instructions === SHARED_CONTEXT &&
  call.request.input.includes(COMPACT_TASK_INSTRUCTIONS)

// Answers an outline call with one movement over its whole window.
const answerWindow = (call: ScriptedCall): void => {
  const { end, start } = windowOf(call)
  call.send(`## ${start}..${end} · Blocks ${start} to ${end}\n`)
  call.send(`gist: What blocks ${start} to ${end} say.\n`)
  call.finish()
}

type ImageSources = Omit<ImageLoaderDeps, "signal">

// For pages with no images, where nothing may be loaded.
const NO_IMAGES: ImageSources = {
  deadlineMs: 50,
  decode: () => Promise.reject(new Error("No image is decoded on this page.")),
  fetchImage: () => Promise.reject(new Error("No image is fetched on this page.")),
  fromPage: () => Promise.resolve(null),
}

const ignorePeak = (): void => {
  // The explore slots' peak is not reported; the shared limiter's is.
}

const start = (
  blocks: readonly Block[],
  options: {
    readonly limit?: number
    readonly streaming?: boolean
    readonly idleMs?: number
    readonly images?: ImageSources
  } = {}
) => {
  const store: PanelStore = createPanelStore()
  store.setState({
    account: {
      accountId: "account",
      canCallModels: true,
      label: "zoe@example.com",
      state: "signed-in",
    },
    cache: "miss",
    currentURL: KEY.url,
    page: { blocks, fingerprint: KEY.fingerprint, state: "extracted", title: "Page", url: KEY.url },
    trail: [{ gist: null, title: "Page", url: KEY.url }],
  })
  const scripted = createScriptedStream()
  const frames = createManualFrames()
  const left: MarkName[] = []
  const marked: { readonly name: MarkName; readonly facts: MarkFacts | undefined }[] = []
  const marks: Marks = {
    clear: () => left.splice(0),
    mark: (name, facts) => {
      left.push(name)
      marked.push({ facts, name })
    },
  }
  const limiter = createLimiter(options.limit ?? MAX_CONCURRENT_REQUESTS, (peak) => {
    store.setState({ maxInFlight: peak })
  })
  const exploreSlots = createLimiter(MAX_CONCURRENT_EXPLORES, ignorePeak)
  const pageCache = createPageCache(createMemoryArea())
  const cache = pageCache.entry(KEY)
  const open = () =>
    createPageSession({
      blocks,
      cache,
      exploreSlots,
      images: options.images ?? NO_IMAGES,
      limiter,
      marks,
      idleMs: options.idleMs ?? 60_000,
      now: () => performance.now(),
      pageTitle: "Page",
      pageURL: KEY.url,
      plan: DEFAULT_WINDOW_PLAN,
      scheduler: frames.scheduler,
      store,
      stream: scripted.stream,
      streaming: options.streaming ?? true,
    })
  const paint = async (): Promise<void> => {
    await settle()
    frames.runFrame()
  }
  const headings = (): string[] => {
    const { keys, rows } = store.getState().outline
    return keys.map((key) => rows.get(key)?.heading ?? "(missing)")
  }
  const status = (): string => panelStatus(store.getState()).status
  return {
    cache,
    elsewhere: pageCache.entry({ ...KEY, url: `${KEY.url}renamed` }),
    frames,
    headings,
    left,
    limiter,
    marked,
    open,
    paint,
    scripted,
    session: open(),
    status,
    store,
  }
}

describe("outline", () => {
  const blocks = sectionedPage(8)
  const windows = planWindows(blocks)

  test("the test page is planned into several windows", () => {
    expect(windows.length).toBeGreaterThanOrEqual(3)
    expect(windows.length).toBeLessThanOrEqual(MAX_CONCURRENT_REQUESTS)
  })

  test("sends one request per window at once, and shows rows in page order as they stream", async () => {
    const { headings, paint, scripted, session, status, store } = start(blocks)
    const finished = session.outline()
    await settle()

    expect(scripted.calls.length).toBe(windows.length)
    expect(scripted.inFlight()).toBe(windows.length)
    expect(store.getState().maxInFlight).toBe(windows.length)
    expect(status()).toBe("outlining")

    // The last window answers first, then the first: its row goes above the one already there.
    const last = scripted.calls.at(-1)
    const [first] = scripted.calls
    if (last === undefined || first === undefined) {
      throw new Error("no calls")
    }
    last.send(`## ${windowOf(last).start}..${windowOf(last).end} · The end\ngist: Last`)
    await paint()
    expect(headings()).toEqual(["The end"])
    expect(store.getState().outline.rows.get(windowOf(last).start)?.gistStatus).toBe("streaming")

    first.send(`## 1..${windowOf(first).end} · The start\ngist: First`)
    await paint()
    expect(headings()).toEqual(["The start", "The end"])
    expect(status()).toBe("outlining")

    last.send(" words.\n")
    last.finish()
    first.send(" words.\n")
    first.finish()
    for (const call of scripted.calls.slice(1, -1)) {
      answerWindow(call)
    }
    await finished
    await paint()

    expect(status()).toBe("ready")
    const { keys, rows } = store.getState().outline
    const movements = keys.flatMap((key, position) => {
      const row = rows.get(key)
      return row === undefined ? [] : [movementOfRow(row, position + 1)]
    })
    expect(movements.length).toBe(windows.length)
    expect(keys.every((key) => rows.get(key)?.gistStatus === "done")).toBe(true)
    expect(verifyOutline(movements, { end: blocks.length, start: 1 })).toEqual([])
    expect(movements[0]?.gist).toBe("First words.")
  })

  test("with streaming off, nothing is shown until a response is complete", async () => {
    const { headings, paint, scripted, session, status } = start(blocks, { streaming: false })
    const finished = session.outline()
    await settle()
    const [first] = scripted.calls
    first?.send(
      `## 1..${first === undefined ? 0 : windowOf(first).end} · Held back\ngist: Not yet.\n`
    )
    await paint()
    expect(headings()).toEqual([])

    for (const call of scripted.calls) {
      if (call !== first) {
        answerWindow(call)
      }
    }
    first?.finish()
    await finished
    await paint()
    expect(headings()[0]).toBe("Held back")
    expect(status()).toBe("ready")
  })

  test("leaves the marks of a run in order, the first row's chunk before its paint", async () => {
    const { left, paint, scripted, session } = start(blocks)
    const finished = session.outline()
    await settle()
    const [first] = scripted.calls
    first?.send("## 1..4 · One\n")
    await settle()
    expect(left.filter((name) => name === "osz:request-sent").length).toBe(windows.length)
    expect(left.at(-1)).toBe("osz:first-row-chunk")
    expect(left).toContain("osz:first-delta")
    expect(left).not.toContain("osz:first-row-painted")

    await paint()
    expect(left.at(-1)).toBe("osz:first-row-painted")

    first?.send("gist: Words.\n")
    await paint()
    expect(left.at(-1)).toBe("osz:first-gist-painted")

    first?.finish()
    for (const call of scripted.calls.slice(1)) {
      answerWindow(call)
    }
    await finished
    expect(left).toContain("osz:outline-complete")
    expect(left).not.toContain("osz:outline-painted")
    await paint()
    expect(left.at(-1)).toBe("osz:outline-painted")
    expect(left.filter((name) => name === "osz:first-row-chunk").length).toBe(1)
  })

  test("a frame containing only gist deltas does no compact lookup and publishes once", async () => {
    const { paint, scripted, session, store } = start(plainPage(4))
    const finished = session.outline()
    await settle()
    const [call] = scripted.calls
    call?.send("## 1..4 · First\ngist: Intro")
    await paint()
    let lookups = 0
    class ObservedCompact extends Map<number, CompactState> {
      override get(key: number): CompactState | undefined {
        lookups += 1
        return super.get(key)
      }
    }
    store.setState({ compact: new ObservedCompact() })
    let writes = 0
    const unsubscribe = store.subscribe(() => {
      writes += 1
    })
    call?.send(" continued")
    call?.send(" in two pieces.")
    await paint()
    expect(store.getState().outline.rows.get(1)?.gist).toBe("Intro continued in two pieces.")
    expect(writes).toBe(1)
    expect(lookups).toBe(0)
    unsubscribe()
    call?.finish()
    await finished
  })

  test("a frame that closes an open section writes once, its points already loading, and the count of sections comes with its rows", async () => {
    const { paint, scripted, session, store } = start(plainPage(6))
    store.setState({ expanded: new Set([1]) })
    const finished = session.outline()
    await settle()
    const [structure] = scripted.calls
    structure?.send("## 1..3 · First\ngist: One.\n")
    await paint()
    const seen: { readonly points: string; readonly rows: number; readonly found: boolean }[] = []
    const unsubscribe = store.subscribe((state) => {
      seen.push({
        found: state.sectionsFound,
        points: state.compact.get(1)?.status ?? "none",
        rows: state.outline.keys.length,
      })
    })
    structure?.send("## 4..6 · Second\ngist: Two.\n")
    structure?.finish()
    await finished
    await settle()
    // The stream has ended, but its last rows wait for the frame: so does the count.
    expect(store.getState().sectionsFound).toBe(false)
    await paint()
    unsubscribe()
    expect(seen).toEqual([{ found: true, points: "streaming", rows: 2 }])
  })

  test("a delta arriving after a frame gets its paint mark only after the next frame", async () => {
    const { frames, left, scripted, session } = start(plainPage(4))
    const finished = session.outline()
    await settle()
    const [call] = scripted.calls
    call?.send("## 1..4 · First\n")
    await settle()
    frames.paint()
    call?.send("gist: Arrived after the paint.")
    await settle()
    frames.afterPaint()
    expect(left).toContain("osz:first-row-painted")
    expect(left).not.toContain("osz:first-gist-painted")
    frames.runFrame()
    expect(left).toContain("osz:first-gist-painted")
    call?.finish()
    await finished
  })

  test("ending a cached session before paint keeps its marks out of the next session", async () => {
    const { left, paint, session } = start(plainPage(4))
    session.showCached({ ...NO_EXTRAS, movements: movementsOver(plainPage(4), 1) })
    session.end()
    await paint()
    expect(left).not.toContain("osz:outline-painted")
  })

  test("a failed window keeps the other windows' rows, and retry runs only the failed one", async () => {
    const { cache, headings, paint, scripted, session, status, store } = start(blocks)
    const finished = session.outline()
    await settle()
    const [broken, ...rest] = scripted.calls
    for (const call of rest) {
      answerWindow(call)
    }
    broken?.fail(failure("network"))
    await finished
    await paint()

    expect(status()).toBe("error")
    expect(panelStatus(store.getState()).error?.kind).toBe("network")
    expect(headings().length).toBe(windows.length - 1)
    // A partial outline is never cached.
    expect(await cache.read()).toBeNull()

    const retried = session.retryFailed()
    await settle()
    expect(scripted.calls.length).toBe(windows.length + 1)
    expect(status()).toBe("outlining")
    expect(headings().length).toBe(windows.length - 1)
    const again = scripted.calls.at(-1)
    expect(again === undefined ? null : windowOf(again)).toEqual(
      broken === undefined ? null : windowOf(broken)
    )
    if (again !== undefined) {
      answerWindow(again)
    }
    await retried
    await paint()

    expect(status()).toBe("ready")
    expect(headings().length).toBe(windows.length)
    const cached = await cache.read()
    expect(cached?.movements.length).toBe(windows.length)
  })

  test("a window that fails midway leaves a valid cover of itself on screen", async () => {
    const { paint, scripted, session, status, store } = start(blocks)
    const finished = session.outline()
    await settle()
    const [broken, ...rest] = scripted.calls
    const window = broken === undefined ? { end: 0, start: 0 } : windowOf(broken)
    broken?.send(`## ${window.start}..${window.start + 1} · Half an outline\ngist: Cut sh`)
    await settle()
    broken?.fail(failure("interrupted"))
    for (const call of rest) {
      answerWindow(call)
    }
    await finished
    await paint()

    expect(status()).toBe("error")
    // The one movement that arrived is run to the end of its window, so it can be scrolled from.
    // Its gist was cut off with the stream, and half a sentence is not kept.
    expect(store.getState().outline.rows.get(window.start)).toMatchObject({
      end: window.end,
      final: true,
      gist: "",
      gistStatus: "failed",
      heading: "Half an outline",
    })
  })

  test("a gist cut off with the stream is not kept when lines end in a bare CR", async () => {
    const { paint, scripted, session, store } = start(blocks)
    const finished = session.outline()
    await settle()
    const [broken, ...rest] = scripted.calls
    const window = broken === undefined ? { end: 0, start: 0 } : windowOf(broken)
    broken?.send(`## ${window.start}..${window.start + 1} · Half an outline\r`)
    broken?.send("gist: Cut sh")
    await settle()
    broken?.fail(failure("interrupted"))
    for (const call of rest) {
      answerWindow(call)
    }
    await finished
    await paint()
    expect(store.getState().outline.rows.get(window.start)).toMatchObject({
      gist: "",
      gistStatus: "failed",
      heading: "Half an outline",
    })
  })

  test("a heading that was still arriving when the stream was cut off is not shown as a row", async () => {
    const page = plainPage(6)
    const { headings, paint, scripted, session, status, store } = start(page)
    const finished = session.outline()
    await settle()
    const [call] = scripted.calls
    call?.send("## 1..3 · A whole movement\ngist: With its gist.\n## 4..6 · Half a head")
    await paint()
    call?.fail(failure("interrupted"))
    await finished
    await paint()

    expect(status()).toBe("error")
    // The unfinished line never opened a row, and it does not become one when the stream ends.
    // The movement before it is run to the end of the window instead.
    // Its gist had been written whole before the stream was cut, so it is kept.
    expect(headings()).toEqual(["A whole movement"])
    expect(store.getState().outline.rows.get(1)).toMatchObject({
      end: page.length,
      final: true,
      gist: "With its gist.",
      gistStatus: "done",
    })
  })

  test("stopping a run keeps what arrived, and continuing asks only for the rest", async () => {
    const { cache, headings, paint, scripted, session, status, store } = start(blocks)
    const finished = session.outline()
    await settle()
    const [done, partial] = scripted.calls
    if (done === undefined || partial === undefined) {
      throw new Error("no calls")
    }
    answerWindow(done)
    const window = windowOf(partial)
    partial.send(`## ${window.start}..${window.start} · Arrived before the stop\ngist: Half a gi`)
    await paint()
    expect(store.getState().sectionsFound).toBe(false)

    session.stop()
    await finished
    await paint()
    // Every request is over, the run reads as stopped, and nothing that arrived is lost.
    expect(scripted.inFlight()).toBe(0)
    expect(status()).toBe("error")
    expect(panelStatus(store.getState()).error?.kind).toBe("cancelled")
    expect(headings()).toEqual([
      `Blocks ${windowOf(done).start} to ${windowOf(done).end}`,
      "Arrived before the stop",
    ])
    // The section that was being written keeps its heading and loses its half sentence.
    expect(store.getState().outline.rows.get(window.start)).toMatchObject({
      end: window.end,
      final: true,
      gist: "",
      gistStatus: "failed",
    })
    expect(await cache.read()).toBeNull()

    const before = scripted.calls.length
    const continued = session.retryFailed()
    await settle()
    // The window that finished is not asked for again.
    expect(scripted.calls.length).toBe(before + windows.length - 1)
    for (const call of scripted.calls.slice(before)) {
      answerWindow(call)
    }
    await continued
    await paint()
    expect(status()).toBe("ready")
    expect(store.getState().sectionsFound).toBe(true)
    expect(headings().length).toBe(windows.length)
  })

  test("a session that has ended sends nothing more to the store", async () => {
    const { headings, paint, scripted, session, status } = start(blocks)
    const finished = session.outline()
    await settle()
    scripted.calls[0]?.send("## 1..4 · Too late\n")
    await settle()
    session.end()
    await finished
    await paint()

    expect(scripted.inFlight()).toBe(0)
    expect(headings()).toEqual([])
    expect(status()).toBe("outlining")
  })
  test("retry drops an obsolete retelling even when its replacement starts at the same block", async () => {
    const { paint, scripted, session, store } = start(plainPage(4))
    const finished = session.outline()
    await settle()
    const [structure] = scripted.calls
    structure?.send("## 1..2 · Old\ngist: Old gist.\n")
    structure?.fail(failure("interrupted"))
    await finished
    await paint()
    store.setState({ expanded: new Set([1]) })
    session.syncCompact()
    await settle()
    const retired = scripted.calls.find(isCompact)
    expect(retired?.open()).toBe(true)

    const retried = session.retryFailed()
    await settle()
    expect(retired?.open()).toBe(false)
    expect(store.getState().expanded.has(1)).toBe(false)
    const replacement = scripted.calls.at(-1)
    replacement?.send("## 1..1 · New\ngist: A different range.\n## 2..4 · Rest\ngist: More.\n")
    replacement?.finish()
    await retried
    await paint()
    expect(store.getState().compact.has(1)).toBe(false)
  })

  test("an inline movement missing its gist can retry only the missing text", async () => {
    const { cache, paint, scripted, session, status, store } = start(plainPage(4))
    const finished = session.outline()
    await settle()
    const [structure] = scripted.calls
    structure?.send("## 1..2 · First\ngist: Ready.\n## 3..4 · Second\n")
    structure?.finish()
    await finished
    await paint()
    expect(status()).toBe("error")
    expect(store.getState().outline.rows.get(3)?.gistStatus).toBe("failed")
    expect(await cache.read()).toBeNull()

    const retried = session.retryFailed()
    await settle()
    const again = scripted.calls.at(-1)
    expect(again === undefined ? false : isGist(again)).toBe(true)
    again?.send("Recovered.")
    again?.finish()
    await retried
    await paint()
    expect(store.getState().outline.rows.get(3)?.gist).toBe("Recovered.")
  })

  test("stopping a retried gist leaves its row failed, not streaming, and without its partial words", async () => {
    const { paint, scripted, session, store } = start(plainPage(4))
    const finished = session.outline()
    await settle()
    const [structure] = scripted.calls
    structure?.send("## 1..2 · First\ngist: Ready.\n## 3..4 · Second\n")
    structure?.finish()
    await finished
    await paint()
    const retried = session.retryFailed()
    await settle()
    scripted.calls.at(-1)?.send("Half a")
    await paint()
    expect(store.getState().outline.rows.get(3)?.gistStatus).toBe("streaming")
    session.stop()
    await retried
    await paint()
    expect(store.getState().outline.rows.get(3)).toMatchObject({ gist: "", gistStatus: "failed" })
  })
})

describe("cache", () => {
  // Short enough to be one window, and one movement that is retold in one part.
  const blocks = plainPage(4)

  test("a retelling that finishes before its outline survives a cached revisit", async () => {
    const { cache, paint, scripted, session, store } = start(blocks)
    store.setState({ expanded: EVERY_SECTION })
    const finished = session.outline()
    await settle()
    const [structure] = scripted.calls
    structure?.send("## 1..2 · First\ngist: First.\n## 3..4 · Second\ngist: Last.\n")
    await paint()
    await settle()
    const early = scripted.calls.find(isCompact)
    early?.send("[1..2] First retelling.\n")
    early?.finish()
    await paint()
    expect(store.getState().compact.get(1)?.status).toBe("ready")
    expect(await cache.read()).toBeNull()
    structure?.finish()
    await finished
    await paint()
    const cached = await cache.read()
    expect(cached?.compact["1..2"]?.[0]?.text).toBe("First retelling.")
    session.end()
  })

  test("the outline's page line becomes the page's gist at once, is cached, and comes back without a request", async () => {
    const first = start(blocks)
    const finished = first.session.outline()
    await settle()
    const [structure] = first.scripted.calls
    structure?.send("page: Four plain blocks make one short page.\n")
    await first.paint()
    expect(first.store.getState().trail[0]?.gist).toBe("Four plain blocks make one short page.")
    structure?.send("## 1..4 · All\ngist: Everything.\n")
    structure?.finish()
    await finished
    await first.paint()
    const cached = await first.cache.read()
    expect(cached?.gist).toBe("Four plain blocks make one short page.")

    const calls = first.scripted.calls.length
    first.store.setState({ trail: [{ gist: "From the meta tag.", title: "Page", url: KEY.url }] })
    if (cached === null) {
      throw new Error("nothing was cached")
    }
    first.open().showCached(cached)
    expect(first.store.getState().trail[0]?.gist).toBe("Four plain blocks make one short page.")
    expect(first.scripted.calls.length).toBe(calls)
  })

  test("an outline without a page line leaves the page's gist as it was", async () => {
    const { cache, paint, scripted, session, store } = start(blocks)
    store.setState({ trail: [{ gist: "From the meta tag.", title: "Page", url: KEY.url }] })
    const finished = session.outline()
    await settle()
    const [structure] = scripted.calls
    structure?.send("## 1..4 · All\ngist: Everything.\n")
    structure?.finish()
    await finished
    await paint()
    expect(store.getState().trail[0]?.gist).toBe("From the meta tag.")
    const cached = await cache.read()
    expect(cached?.gist).toBe("")
  })

  test("a finished outline and its compact renditions come back without a request", async () => {
    const first = start(blocks)
    const finished = first.session.outline()
    await settle()
    for (const call of first.scripted.calls) {
      answerWindow(call)
    }
    await finished
    await first.paint()
    const [key] = first.store.getState().outline.keys
    first.store.setState({ expanded: new Set([key ?? 0]) })
    first.session.syncCompact()
    await settle()
    const compact = first.scripted.calls.at(-1)
    expect(compact === undefined ? false : isCompact(compact)).toBe(true)
    compact?.send("[1] Retold in brief.\n")
    compact?.finish()
    await first.paint()
    await first.paint()
    await settle()
    expect(first.store.getState().compact.get(key ?? 0)?.status).toBe("ready")

    const cached = await first.cache.read()
    const calls = first.scripted.calls.length
    const again = first.open()
    first.store.setState({ compact: new Map(), expanded: new Set() })
    if (cached === null) {
      throw new Error("nothing was cached")
    }
    again.showCached(cached)
    expect(first.status()).toBe("ready")
    expect(first.store.getState().compact.get(key ?? 0)).toEqual({
      error: null,
      parts: [[{ range: { end: 1, start: 1 }, text: "Retold in brief." }]],
      status: "ready",
    })
    expect(first.left.at(-1)).toBe("osz:outline-complete")
    await first.paint()
    expect(first.left.at(-1)).toBe("osz:outline-painted")
    expect(first.scripted.calls.length).toBe(calls)
  })
})

describe("compact", () => {
  const blocks = sectionedPage(6)
  const cached = { ...NO_EXTRAS, movements: movementsOver(blocks, 12) }

  test("every section opened at once never has more than eight requests in flight", async () => {
    const { paint, scripted, session, store } = start(blocks)
    session.showCached(cached)
    store.setState({ expanded: EVERY_SECTION })
    session.syncCompact()
    await settle()

    expect(scripted.calls.length).toBe(MAX_CONCURRENT_REQUESTS)
    expect(scripted.inFlight()).toBe(MAX_CONCURRENT_REQUESTS)
    expect([...store.getState().compact.values()].every((one) => one.status === "streaming")).toBe(
      true
    )
    expect(store.getState().compact.size).toBe(12)

    scripted.calls[0]?.send("[1] Retold.\n")
    scripted.calls[0]?.finish()
    await paint()
    await settle()
    expect(scripted.calls.length).toBe(MAX_CONCURRENT_REQUESTS + 1)
    expect(scripted.inFlight()).toBe(MAX_CONCURRENT_REQUESTS)

    for (const call of scripted.calls) {
      call.send("Retold in brief.\n")
      call.finish()
    }
    await paint()
    await settle()
    for (const call of scripted.calls) {
      call.send("Retold in brief.\n")
      call.finish()
    }
    await paint()
    expect(scripted.calls.length).toBe(12)
    expect(store.getState().maxInFlight).toBe(MAX_CONCURRENT_REQUESTS)
    expect([...store.getState().compact.values()].every((one) => one.status === "ready")).toBe(true)
  })

  test("outline and compact requests share one limit", async () => {
    const page = sectionedPage(8)
    const planned = planWindows(page).length
    const limit = planned - 1
    const { paint, scripted, session, store } = start(page, { limit })
    store.setState({ expanded: EVERY_SECTION })
    const finished = session.outline()
    await settle()
    // One window is left waiting for a slot.
    expect(scripted.inFlight()).toBe(limit)

    // The first window's movement finishes. Its compact request and the waiting window both
    // want the one slot that frees up, and the window was first in line.
    const [first] = scripted.calls
    if (first !== undefined) {
      answerWindow(first)
    }
    await paint()
    await settle()
    expect(scripted.inFlight()).toBe(limit)
    expect(scripted.calls.filter(isCompact).length).toBe(0)
    expect(store.getState().compact.get(1)?.status).toBe("streaming")

    for (const call of scripted.calls.slice(1)) {
      answerWindow(call)
    }
    await finished
    await paint()
    await settle()
    expect(scripted.inFlight()).toBeLessThanOrEqual(limit)
    expect(scripted.calls.filter(isCompact).length).toBeGreaterThan(0)
    expect(store.getState().maxInFlight).toBe(limit)
  })

  test("a movement is retold only once it is final, and a failure can be retried", async () => {
    const page = plainPage(6)
    const { paint, scripted, session, store } = start(page)
    store.setState({ expanded: EVERY_SECTION })
    const finished = session.outline()
    await settle()
    const [outline] = scripted.calls
    outline?.send(`## 1..${page.length} · Everything\ngist: All of it`)
    await paint()
    // The row is on screen but still streaming, so its range could still move.
    expect(scripted.calls.length).toBe(1)

    outline?.send(".\n")
    outline?.finish()
    await finished
    await paint()
    await settle()
    const compact = scripted.calls.at(-1)
    expect(compact === undefined ? false : isCompact(compact)).toBe(true)

    compact?.send("[1] Half a retelling")
    await paint()
    compact?.fail(failure("unavailable"))
    await paint()
    expect(store.getState().compact.get(1)).toMatchObject({ status: "error" })
    expect(store.getState().compact.get(1)?.error?.kind).toBe("unavailable")

    session.retryCompact(1)
    await settle()
    expect(store.getState().compact.get(1)).toEqual({
      error: null,
      parts: [[]],
      status: "streaming",
    })
    scripted.calls.at(-1)?.send("[1] A whole retelling.\n")
    scripted.calls.at(-1)?.finish()
    await paint()
    expect(store.getState().compact.get(1)).toEqual({
      error: null,
      parts: [[{ range: { end: 1, start: 1 }, text: "A whole retelling." }]],
      status: "ready",
    })
  })
})

// Starts an outline and has its one outline call write two headings, which closes the first.
const outlineThree = async (context: ReturnType<typeof start>) => {
  const finished = context.session.outline()
  await settle()
  const [structure] = context.scripted.calls
  structure?.send("## 1..10 · One\n## 11..20 · Two\n")
  await context.paint()
  return { finished, structure }
}

describe("separate gists", () => {
  // Unheaded prose long enough that the planner asks for headings first and gists from calls of
  // their own.
  const blocks = plainPage(30)

  test("the test page is planned as one window with separate gists", () => {
    expect(planWindows(blocks).map((window) => window.gists)).toEqual(["separate"])
  })

  test("each movement's gist is asked for as its range becomes final, first section first, and its mark names it", async () => {
    const { marked, paint, scripted, session } = start(blocks)
    const finished = session.outline()
    await settle()
    const [structure] = scripted.calls
    const gists = (): string[] =>
      scripted.calls
        .filter(isGist)
        .map((call) => SECTION.exec(call.request.input)?.groups?.name ?? "?")
    const sent = (): unknown[] =>
      marked.flatMap(({ facts, name }) =>
        name === "osz:request-sent" && facts?.kind === "gist" ? [facts.movement] : []
      )
    // The headings arrive one per frame, as they do live.
    structure?.send("## 1..10 · One\n")
    await paint()
    expect(gists()).toEqual([])
    structure?.send("## 11..20 · Two\n")
    await paint()
    expect(gists()).toEqual(["One"])
    // The last heading and the end of the stream arrive within one frame, as they often do live.
    structure?.send("## 21..30 · Three\n")
    structure?.finish()
    await settle()
    expect(gists()).toEqual(["One", "Two", "Three"])
    await paint()
    expect(gists()).toEqual(["One", "Two", "Three"])
    expect(sent()).toEqual([1, 2, 3])
    for (const call of scripted.calls.filter((one) => one.open())) {
      call.send("A gist.\n")
      call.finish()
    }
    await finished
  })

  test("a movement's gist call starts when it closes, and its row streams until the gist is done", async () => {
    const context = start(blocks)
    const { finished, structure } = await outlineThree(context)
    const { scripted, store } = context

    // The second heading closed the first movement: its range is final and its gist is on its way.
    expect(scripted.calls.length).toBe(2)
    const [, firstGist] = scripted.calls
    expect(firstGist === undefined ? false : isGist(firstGist)).toBe(true)
    expect(firstGist?.request.input).toContain("Section: One")
    expect(store.getState().outline.rows.get(1)).toMatchObject({
      end: 10,
      final: true,
      gist: "",
      gistStatus: "streaming",
    })
    expect(store.getState().outline.rows.get(11)).toMatchObject({ final: false })

    firstGist?.send("The first ten blocks, ")
    await context.paint()
    expect(store.getState().outline.rows.get(1)?.gist).toBe("The first ten blocks,")
    firstGist?.send("summed up.\n")
    firstGist?.finish()
    await context.paint()
    expect(store.getState().outline.rows.get(1)).toMatchObject({
      gist: "The first ten blocks, summed up.",
      gistStatus: "done",
    })

    structure?.send("## 21..30 · Three\n")
    structure?.finish()
    await context.paint()
    // Every heading and range is in, which is its own milestone; the outline is not complete.
    expect(context.left).toContain("osz:headings-complete")
    expect(context.left).not.toContain("osz:outline-complete")
    expect(context.status()).toBe("outlining")
    expect(scripted.calls.filter(isGist).length).toBe(3)

    for (const call of scripted.calls.filter((one) => one.open())) {
      call.send("A gist.\n")
      call.finish()
    }
    await finished
    await context.paint()
    expect(context.status()).toBe("ready")
    expect(context.left).toContain("osz:outline-complete")
    const cached = await context.cache.read()
    expect(cached?.movements.map((movement) => movement.gist)).toEqual([
      "The first ten blocks, summed up.",
      "A gist.",
      "A gist.",
    ])
  })

  test("a failed gist keeps the outline, marks its row, and retry asks only for that gist", async () => {
    const context = start(blocks)
    const { finished, structure } = await outlineThree(context)
    const { scripted, store } = context
    structure?.send("## 21..30 · Three\n")
    structure?.finish()
    await settle()
    const [one, two, three] = scripted.calls.filter(isGist)
    one?.send("Gist one.\n")
    one?.finish()
    two?.fail(failure("unavailable"))
    three?.send("Gist three.\n")
    three?.finish()
    await finished
    await context.paint()

    expect(context.status()).toBe("error")
    expect(context.headings()).toEqual(["One", "Two", "Three"])
    expect(store.getState().outline.rows.get(11)).toMatchObject({
      final: true,
      gistStatus: "failed",
    })
    expect(store.getState().outline.rows.get(21)?.gistStatus).toBe("done")
    expect(await context.cache.read()).toBeNull()

    const calls = scripted.calls.length
    const retried = context.session.retryFailed()
    await settle()
    expect(scripted.calls.length).toBe(calls + 1)
    const again = scripted.calls.at(-1)
    expect(again === undefined ? false : isGist(again)).toBe(true)
    expect(again?.request.input).toContain("Section: Two")
    expect(context.headings()).toEqual(["One", "Two", "Three"])
    expect(store.getState().outline.rows.get(11)?.gistStatus).toBe("streaming")

    again?.send("Gist two.\n")
    again?.finish()
    await retried
    await context.paint()
    expect(context.status()).toBe("ready")
    const cached = await context.cache.read()
    expect(cached?.movements.map((movement) => movement.gist)).toEqual([
      "Gist one.",
      "Gist two.",
      "Gist three.",
    ])
  })

  test("gist calls wait their turn under the same limit as the window that spawned them", async () => {
    const context = start(blocks, { limit: 2 })
    const { finished, structure } = await outlineThree(context)
    structure?.send("## 21..25 · Three\n## 26..30 · Four\n")
    await settle()
    // Three movements have closed, but only one slot is free beside the outline call.
    expect(context.scripted.inFlight()).toBe(2)
    expect(context.scripted.calls.filter(isGist).length).toBe(1)

    structure?.finish()
    await settle()
    expect(context.scripted.inFlight()).toBe(2)
    context.session.end()
    await finished
    expect(context.store.getState().maxInFlight).toBe(2)
  })

  test("when the outline call fails, its gist calls stop and the window starts over on retry", async () => {
    const context = start(blocks)
    const { finished, structure } = await outlineThree(context)
    const { scripted } = context
    const [, gist] = scripted.calls
    expect(gist?.open()).toBe(true)

    structure?.fail(failure("network"))
    await finished
    await context.paint()
    expect(gist?.open()).toBe(false)
    expect(context.status()).toBe("error")
    // What arrived stays on screen as a valid cover until the retry replaces it.
    expect(context.headings()).toEqual(["One", "Two"])
    expect(context.store.getState().outline.rows.get(1)?.gistStatus).toBe("failed")
    expect(context.store.getState().outline.rows.get(11)).toMatchObject({
      end: 30,
      final: true,
      gistStatus: "failed",
    })

    const retried = context.session.retryFailed()
    await settle()
    expect(context.headings()).toEqual([])
    const again = scripted.calls.at(-1)
    expect(again === undefined ? true : isGist(again)).toBe(false)
    context.session.end()
    await retried
  })
})

describe("compact parts", () => {
  // Past the size at which one section's points are asked for in several requests.
  const blocks = plainPage(30)
  const [movement] = movementsOver(blocks, 1)
  const parts = movement === undefined ? [] : planCompactParts(blocks, movement.range)

  test("the test movement is long enough to be retold in several parts", () => {
    expect(parts.length).toBeGreaterThan(1)
  })

  test("a long movement is retold by parallel calls whose paragraphs stay in page order", async () => {
    const { cache, left, paint, scripted, session, store } = start(blocks)
    await cache.writeOutline(movement === undefined ? [] : [movement], NO_EXTRAS)
    session.showCached({
      compact: {},
      explore: {},
      gist: "",
      movements: movement === undefined ? [] : [movement],
      related: null,
      revision: "",
    })
    store.setState({ expanded: EVERY_SECTION })
    session.syncCompact()
    await settle()

    expect(scripted.calls.length).toBe(parts.length)
    expect(scripted.calls.map(partStartOf)).toEqual(parts.map((part) => part.start))

    // The last part answers first; its paragraph still comes last on screen.
    const last = scripted.calls.at(-1)
    const [first] = scripted.calls
    last?.send(`[${parts.at(-1)?.start}] The end, retold.\n`)
    await paint()
    first?.send("[1] The start, retold.\n")
    await paint()
    const shown = (): string[] =>
      (store.getState().compact.get(1)?.parts ?? []).flat().map((paragraph) => paragraph.text)
    expect(shown()).toEqual(["The start, retold.", "The end, retold."])
    expect(store.getState().compact.get(1)?.status).toBe("streaming")

    for (const call of scripted.calls) {
      call.finish()
    }
    await paint()
    await paint()
    await settle()
    expect(store.getState().compact.get(1)?.status).toBe("ready")
    expect(left.filter((name) => name === "osz:compact-request").length).toBe(1)
    expect(left.filter((name) => name === "osz:compact-complete").length).toBe(1)
    const cached = await cache.read()
    expect(cached?.compact[`1..${blocks.length}`]?.map((paragraph) => paragraph.text)).toEqual([
      "The start, retold.",
      "The end, retold.",
    ])
  })

  test("a completed request with no retelling leaves every part retryable", async () => {
    const { cache, paint, scripted, session, store } = start(blocks)
    session.showCached({
      compact: {},
      explore: {},
      gist: "",
      movements: movement === undefined ? [] : [movement],
      related: null,
      revision: "",
    })
    store.setState({ expanded: EVERY_SECTION })
    session.syncCompact()
    await settle()
    for (const call of scripted.calls) {
      call.finish()
    }
    await paint()
    expect(store.getState().compact.get(1)?.error?.kind).toBe("invalid-response")
    expect(await cache.read()).toBeNull()
    session.retryCompact(1)
    await settle()
    expect(scripted.calls.length).toBe(parts.length * 2)
    session.end()
  })

  test("a retelling cut off mid-stream keeps its typed words and drops a line that only had its range", async () => {
    const short = plainPage(4)
    const [whole] = movementsOver(short, 1)
    const { left, paint, scripted, session, store } = start(short)
    session.showCached({ ...NO_EXTRAS, movements: whole === undefined ? [] : [whole] })
    store.setState({ expanded: EVERY_SECTION })
    session.syncCompact()
    await settle()
    const [call] = scripted.calls
    // The range of a paragraph arrives before its words, and no paint is claimed for it.
    call?.send("[1] ")
    await paint()
    expect(left).not.toContain("osz:compact-first-painted")
    call?.send("A whole paragraph.\n[2] Half a para")
    await paint()
    expect(left).toContain("osz:compact-first-painted")
    call?.send("graph\n[3")
    await paint()
    call?.fail(failure("interrupted"))
    await paint()
    await paint()

    const compact = store.getState().compact.get(1)
    expect(compact?.status).toBe("error")
    expect(compact?.parts.flat()).toEqual([
      { range: { end: 1, start: 1 }, text: "A whole paragraph." },
      { range: { end: 2, start: 2 }, text: "Half a paragraph" },
    ])
  })

  test("one failed part fails the rendition and keeps what the others wrote", async () => {
    const { paint, scripted, session, store } = start(blocks)
    session.showCached({
      compact: {},
      explore: {},
      gist: "",
      movements: movement === undefined ? [] : [movement],
      related: null,
      revision: "",
    })
    store.setState({ expanded: EVERY_SECTION })
    session.syncCompact()
    await settle()
    const [first, ...rest] = scripted.calls
    first?.send("[1] The start, retold.\n")
    first?.finish()
    for (const call of rest) {
      call.fail(failure("unavailable"))
    }
    await paint()
    await paint()
    const compact = store.getState().compact.get(1)
    expect(compact?.status).toBe("error")
    expect(compact?.error?.kind).toBe("unavailable")
    expect(compact?.parts.flat().map((paragraph) => paragraph.text)).toEqual(["The start, retold."])
  })

  test("retrying a failed rendition asks only for the parts that are missing", async () => {
    const { cache, paint, scripted, session, store } = start(blocks)
    await cache.writeOutline(movement === undefined ? [] : [movement], NO_EXTRAS)
    session.showCached({
      compact: {},
      explore: {},
      gist: "",
      movements: movement === undefined ? [] : [movement],
      related: null,
      revision: "",
    })
    store.setState({ expanded: EVERY_SECTION })
    session.syncCompact()
    await settle()
    const [first, ...rest] = scripted.calls
    first?.send("[1] The start, retold.\n")
    first?.finish()
    for (const call of rest) {
      call.fail(failure("unavailable"))
    }
    await paint()
    await paint()

    session.retryCompact(1)
    await settle()
    const again = scripted.calls.slice(parts.length)
    expect(again.map(partStartOf)).toEqual(parts.slice(1).map((part) => part.start))
    // The part that succeeded is neither asked for again nor taken off the screen.
    const during = store.getState().compact.get(1)
    expect(during?.status).toBe("streaming")
    expect(during?.parts.flat().map((paragraph) => paragraph.text)).toEqual(["The start, retold."])

    for (const call of again) {
      call.send(`[${partStartOf(call)}] Block ${partStartOf(call)}, retold.\n`)
      call.finish()
    }
    await paint()
    await paint()
    await settle()
    const texts = [
      "The start, retold.",
      ...parts.slice(1).map((part) => `Block ${part.start}, retold.`),
    ]
    expect(store.getState().compact.get(1)?.status).toBe("ready")
    expect(
      store
        .getState()
        .compact.get(1)
        ?.parts.flat()
        .map((paragraph) => paragraph.text)
    ).toEqual(texts)
    const cached = await cache.read()
    expect(cached?.compact[`1..${blocks.length}`]?.map((paragraph) => paragraph.text)).toEqual(
      texts
    )
  })
})

describe("one limit for every kind of request", () => {
  // Long unheaded prose: one outline call for the headings, a gist call per movement, and with
  // every section open, compact calls for every movement as it closes.
  const blocks = plainPage(30)
  const LIMIT = 3

  test("window, gist and compact-part requests never exceed it together", async () => {
    const context = start(blocks, { limit: LIMIT })
    const { scripted, session, store } = context
    store.setState({ expanded: EVERY_SECTION })
    const finished = session.outline()
    await settle()
    const [structure] = scripted.calls
    structure?.send("## 1..10 · One\n## 11..20 · Two\n## 21..30 · Three\n")
    await context.paint()
    await settle()

    // Two movements have closed, each wanting a gist and a retelling, with one slot taken by the
    // outline call that is still open.
    expect(scripted.inFlight()).toBe(LIMIT)
    const kinds = (): string[] =>
      scripted.calls.map((call) => {
        if (isGist(call)) {
          return "gist"
        }
        return isCompact(call) ? "compact" : "outline"
      })
    expect(kinds().slice(0, LIMIT)).toEqual(["outline", "gist", "gist"])

    // Finishing calls one at a time lets the waiting ones in, never more than the limit at once.
    const drain = async (rounds: number): Promise<void> => {
      if (rounds === 0 || scripted.inFlight() === 0) {
        return
      }
      const open = scripted.calls.find((call) => call.open())
      open?.send(isCompact(open) ? `[${partStartOf(open) || 1}] Retold.\n` : "A gist.\n")
      open?.finish()
      await context.paint()
      await settle()
      expect(scripted.inFlight()).toBeLessThanOrEqual(LIMIT)
      await drain(rounds - 1)
    }
    await drain(40)
    await finished
    await context.paint()

    expect(new Set(kinds())).toEqual(new Set(["outline", "gist", "compact"]))
    expect(store.getState().maxInFlight).toBe(LIMIT)
    expect(context.status()).toBe("ready")
  })
})

describe("a page whose URL changes under the same content", () => {
  const blocks = plainPage(4)

  test("a finished outline is copied to the new URL's cache entry, with its retellings", async () => {
    const context = start(blocks)
    const { elsewhere, paint, scripted, session, store } = context
    const finished = session.outline()
    await settle()
    for (const call of scripted.calls) {
      answerWindow(call)
    }
    await finished
    await paint()
    store.setState({ expanded: EVERY_SECTION })
    session.syncCompact()
    await settle()
    scripted.calls.at(-1)?.send("[1] Retold.\n")
    scripted.calls.at(-1)?.finish()
    await paint()
    await paint()
    await settle()
    expect(await elsewhere.read()).toBeNull()

    session.rekey(elsewhere, { title: "Page", url: `${KEY.url}renamed` })
    await settle()
    expect(await elsewhere.read()).toEqual(await context.cache.read())
    const copied = await elsewhere.read()
    expect(Object.keys(copied?.compact ?? {})).toEqual([`1..${blocks.length}`])
  })

  test("requests from then on name the page by its new URL, and what was found beside the old one stays behind", async () => {
    const { elsewhere, paint, scripted, session, store } = start(blocks)
    await elsewhere.writeOutline(movementsOver(blocks, 1), NO_EXTRAS)
    session.showCached({ ...NO_EXTRAS, movements: movementsOver(blocks, 1) })
    session.findRelated()
    await settle()
    const draft = scripted.calls.find(isRelated)
    expect(draft?.request.content).toContain(KEY.url)

    // The site moves the same content to another URL while the search runs.
    const published = `${KEY.url}renamed`
    session.rekey(elsewhere, { title: "Published", url: published })
    await settle()
    expect(draft?.open()).toBe(false)
    expect(store.getState().related.status).toBe("idle")
    await paint()
    const copied = await elsewhere.read()
    expect(copied?.related).toBeNull()

    session.findRelated()
    await settle()
    const again = scripted.calls.findLast(isRelated)
    expect(again?.request.content).toContain(published)
    expect(again?.request.content).toContain("Published")
  })

  test("an outline still running is saved under the new URL when it finishes", async () => {
    const { cache, elsewhere, paint, scripted, session } = start(blocks)
    const finished = session.outline()
    await settle()
    session.rekey(elsewhere, { title: "Page", url: `${KEY.url}renamed` })
    for (const call of scripted.calls) {
      answerWindow(call)
    }
    await finished
    await paint()
    await settle()
    const saved = await elsewhere.read()
    expect(saved?.movements.length).toBe(1)
    expect(await cache.read()).toBeNull()
  })
})

const isExplore = (call: ScriptedCall): boolean =>
  call.request.instructions === SHARED_CONTEXT &&
  call.request.input.includes(EXPLORE_TASK_INSTRUCTIONS)

// Opens nodes the way the explore action does, and lets the session start what it may.
const openNodes = (context: ReturnType<typeof start>, ...paths: string[]): void => {
  context.store.setState((state) => ({ exploring: new Set([...state.exploring, ...paths]) }))
  context.session.syncExplore()
}

describe("explore", () => {
  const blocks = plainPage(4)
  const movements = movementsOver(blocks, 1)
  const POINTS = [
    { range: { end: 1, start: 1 }, text: "Point one." },
    { range: { end: 3, start: 2 }, text: "Point two." },
    { range: { end: 4, start: 4 }, text: "Point three." },
  ]

  // A cached page whose one section has its points, so they can be explored at once.
  const withPoints = async (options: Parameters<typeof start>[1] = {}) => {
    const context = start(blocks, options)
    await context.cache.writeOutline(movements, {
      ...NO_EXTRAS,
      compact: { [`1..${blocks.length}`]: POINTS },
    })
    context.session.showCached({
      compact: { [`1..${blocks.length}`]: POINTS },
      explore: {},
      gist: "",
      movements,
      related: null,
      revision: "",
    })
    await context.paint()
    return context
  }

  test("a point is explored with web search: searching, then bullets one frame at a time, then cached", async () => {
    const context = await withPoints()
    const { cache, marked, paint, scripted, store } = context
    openNodes(context, "1/0.1")
    await settle()
    const [call] = scripted.calls
    expect(scripted.calls.length).toBe(1)
    expect(call?.request.webSearch).toBe(true)
    expect(call?.request.images).toBeUndefined()
    // The one request that carries the page's title and URL, and the point it goes beyond.
    expect(call?.request.content).toContain("Page")
    expect(call?.request.content).toContain(KEY.url)
    expect(call?.request.input).toContain("Point two.")
    expect(store.getState().explore.get("1/0.1")?.status).toBe("searching")

    call?.search()
    await paint()
    expect(store.getState().explore.get("1/0.1")?.status).toBe("searching")

    let writes = 0
    const unsubscribe = store.subscribe(() => {
      writes += 1
    })
    call?.send("- First detail [A](https://example.org/a)\n- Sec")
    call?.send("ond")
    await paint()
    expect(writes).toBe(1)
    const first = store.getState().explore.get("1/0.1")?.bullets[0]
    expect(store.getState().explore.get("1/0.1")).toEqual({
      bullets: [
        { link: { title: "A", url: "https://example.org/a" }, text: "First detail" },
        { link: undefined, text: "Second" },
      ],
      error: null,
      status: "streaming",
    })

    call?.send(" detail, from the page alone.\n")
    await paint()
    expect(store.getState().explore.get("1/0.1")?.bullets[0]).toBe(first)
    call?.finish()
    await paint()
    await settle()
    unsubscribe()
    const done = store.getState().explore.get("1/0.1")
    expect(done?.status).toBe("ready")
    expect(done?.bullets[1]).toEqual({
      link: undefined,
      text: "Second detail, from the page alone.",
    })
    expect(
      marked.flatMap(({ facts, name }) => (name.startsWith("osz:explore") ? [[name, facts]] : []))
    ).toEqual([
      ["osz:explore-request", { depth: 3 }],
      ["osz:explore-first-painted", { depth: 3 }],
      ["osz:explore-complete", { bullets: 2, cachedInputTokens: 0, depth: 3, outputTokens: 5 }],
    ])
    const cached = await cache.read()
    expect(cached?.explore).toEqual({ "1/0.1": done?.bullets ?? [] })
  })

  test("a node opened before its text is final waits, then asks with the trail down to it", async () => {
    const context = start(blocks)
    const { paint, scripted, session, store } = context
    await context.cache.writeOutline(movements, NO_EXTRAS)
    session.showCached({ ...NO_EXTRAS, movements })
    store.setState({ expanded: new Set([1]) })
    session.syncCompact()
    await settle()
    const points = scripted.calls.find(isCompact)
    points?.send("[1] Point one.\n[2..3] Point two.\n")
    await paint()
    // The first point is closed, but its section's points are still being written.
    openNodes(context, "1/0.0", "1/0.0/1")
    await settle()
    expect(scripted.calls.some(isExplore)).toBe(false)

    points?.finish()
    await paint()
    await settle()
    const top = scripted.calls.filter(isExplore)
    expect(top.length).toBe(1)
    top[0]?.send("- Outer one [A](https://example.org/a)\n- Outer two.\n")
    await paint()
    // The bullet below is final, but its parent's answer is not complete yet.
    expect(scripted.calls.filter(isExplore).length).toBe(1)
    top[0]?.finish()
    await paint()
    await settle()
    const [, nested] = scripted.calls.filter(isExplore)
    expect(nested?.request.input).toContain("Point one.")
    expect(nested?.request.input).toContain("Outer two.")
    expect(nested?.request.input).not.toContain("Outer one.")
  })

  test("stopping a node that waits for its text to be final closes it, so it never asks", async () => {
    const context = start(blocks)
    const { paint, scripted, session, store } = context
    await context.cache.writeOutline(movements, NO_EXTRAS)
    session.showCached({ ...NO_EXTRAS, movements })
    store.setState({ expanded: new Set([1]) })
    session.syncCompact()
    await settle()
    const points = scripted.calls.find(isCompact)
    points?.send("[1] Point one.\n[2..3] Point two.\n")
    await paint()
    openNodes(context, "1/0.0")
    session.stopExplore("1/0.0")
    expect(store.getState().exploring.has("1/0.0")).toBe(false)
    points?.finish()
    await paint()
    await settle()
    expect(scripted.calls.some(isExplore)).toBe(false)
  })

  test("an answer that names no source fails, can be retried, and is not cached", async () => {
    const context = await withPoints()
    const { cache, paint, scripted, store } = context
    openNodes(context, "1/0.0")
    await settle()
    scripted.calls[0]?.send("- A claim with no source.\n- Another.\n")
    scripted.calls[0]?.finish()
    await paint()
    await settle()
    expect(store.getState().explore.get("1/0.0")).toMatchObject({
      error: { kind: "invalid-response" },
      status: "error",
    })
    const cached = await cache.read()
    expect(cached?.explore).toEqual({})
  })

  test("no more than two explore requests run at once", async () => {
    const context = await withPoints()
    const { paint, scripted } = context
    openNodes(context, "1/0.0", "1/0.1", "1/0.2")
    await settle()
    expect(scripted.inFlight()).toBe(2)
    scripted.calls[0]?.send("- Done.\n")
    scripted.calls[0]?.finish()
    await paint()
    await settle()
    expect(scripted.calls.length).toBe(3)
    expect(scripted.inFlight()).toBe(2)
  })

  test("stopping keeps what arrived as a retryable failure, and retrying drops what lay below", async () => {
    const context = await withPoints()
    const { cache, paint, scripted, session, store } = context
    openNodes(context, "1/0.0")
    await settle()
    scripted.calls[0]?.send("- Kept so far [A](https://example.org/a)\n- Half a")
    await paint()
    session.stopExplore("1/0.0")
    await settle()
    await paint()
    expect(scripted.calls[0]?.open()).toBe(false)
    expect(store.getState().explore.get("1/0.0")).toMatchObject({
      bullets: [{ text: "Kept so far" }, { link: undefined, text: "Half a" }],
      error: { kind: "cancelled" },
      status: "error",
    })
    const cached = await cache.read()
    expect(cached?.explore).toEqual({})

    // Something below it, opened by hand, goes when the node is asked for again.
    store.setState((state) => ({ exploring: new Set([...state.exploring, "1/0.0/0"]) }))
    session.retryExplore("1/0.0")
    await settle()
    expect([...store.getState().exploring]).toEqual(["1/0.0"])
    expect(store.getState().explore.get("1/0.0")?.status).toBe("searching")
    expect(scripted.calls.length).toBe(2)
  })

  test("points written again take the nodes opened on them along", async () => {
    const context = start(blocks)
    const { paint, scripted, session, store } = context
    await context.cache.writeOutline(movements, NO_EXTRAS)
    session.showCached({ ...NO_EXTRAS, movements })
    store.setState({ expanded: new Set([1]) })
    session.syncCompact()
    await settle()
    scripted.calls[0]?.send("[1] Point one.\n[2] Point two.\n")
    scripted.calls[0]?.fail(failure("unavailable"))
    await paint()
    openNodes(context, "1/0.0")
    expect(store.getState().compact.get(1)?.status).toBe("error")

    session.retryCompact(1)
    await settle()
    expect(store.getState().exploring.size).toBe(0)
    scripted.calls.at(-1)?.send("[1] Another point.\n")
    scripted.calls.at(-1)?.finish()
    await paint()
    await settle()
    expect(scripted.calls.some(isExplore)).toBe(false)
  })

  test("a row written again takes its explored nodes along, request and all", async () => {
    const { paint, scripted, session, store } = start(blocks)
    const finished = session.outline()
    await settle()
    const [structure] = scripted.calls
    structure?.send("## 1..2 · Old\ngist: Old gist.\n")
    structure?.fail(failure("interrupted"))
    await finished
    await paint()
    store.setState({ expanded: new Set([1]) })
    session.syncCompact()
    await settle()
    scripted.calls.find(isCompact)?.send("[1] Old point.\n")
    scripted.calls.find(isCompact)?.finish()
    await paint()
    await settle()
    store.setState({ exploring: new Set(["1/0.0"]) })
    session.syncExplore()
    await settle()
    const retired = scripted.calls.find(isExplore)
    expect(retired?.open()).toBe(true)

    const retried = session.retryFailed()
    await settle()
    expect(retired?.open()).toBe(false)
    expect(store.getState().exploring.size).toBe(0)
    expect(store.getState().explore.size).toBe(0)
    scripted.calls.at(-1)?.send("## 1..4 · New\ngist: All of it.\n")
    scripted.calls.at(-1)?.finish()
    await retried
    await paint()
    expect(store.getState().explore.size).toBe(0)
  })

  test("an explore result that finishes before its outline is cached with it", async () => {
    const { cache, paint, scripted, session, store } = start(blocks)
    const finished = session.outline()
    await settle()
    const [structure] = scripted.calls
    // The second heading closes the first section, so its points can be written at once.
    structure?.send("## 1..2 · First\ngist: First.\n## 3..4 · Second\ngist: Last.\n")
    await paint()
    store.setState({ expanded: new Set([1]) })
    session.syncCompact()
    await settle()
    expect(scripted.calls.some(isCompact)).toBe(true)
    scripted.calls.find(isCompact)?.send("[1] A point.\n")
    scripted.calls.find(isCompact)?.finish()
    await paint()
    await settle()
    store.setState({ exploring: new Set(["1/0.0"]) })
    session.syncExplore()
    await settle()
    expect(scripted.calls.some(isExplore)).toBe(true)
    scripted.calls.find(isExplore)?.send("- Beyond the page [A](https://example.org/a)\n")
    scripted.calls.find(isExplore)?.finish()
    await paint()
    await settle()
    expect(await cache.read()).toBeNull()

    structure?.finish()
    await finished
    await settle()
    const cached = await cache.read()
    expect(cached?.explore).toEqual({
      "1/0.0": [{ link: { title: "A", url: "https://example.org/a" }, text: "Beyond the page" }],
    })
  })
})

describe("explore across a cached revisit", () => {
  // Long enough that its points are asked for in several parts.
  const blocks = plainPage(30)
  const movements = movementsOver(blocks, 1)
  const parts = planCompactParts(blocks, { end: blocks.length, start: 1 })

  test("cached points keep the parts they were written in, so explored paths still match", async () => {
    const { cache, paint, scripted, session, store, open } = start(blocks)
    await cache.writeOutline(movements, NO_EXTRAS)
    session.showCached({ ...NO_EXTRAS, movements })
    store.setState({ expanded: new Set([1]) })
    session.syncCompact()
    await settle()
    for (const [index, call] of scripted.calls.entries()) {
      call.send(`[${parts[index]?.start}] Point of part ${index}.\n`)
      call.finish()
    }
    await paint()
    await paint()
    await settle()
    const live = store.getState().compact.get(1)?.parts
    expect(live?.length).toBe(parts.length)
    const path = `1/${parts.length - 1}.0`
    store.setState({ exploring: new Set([path]) })
    session.syncExplore()
    await settle()
    const explore = scripted.calls.find(isExplore)
    expect(explore?.request.input).toContain(`Point of part ${parts.length - 1}.`)
    explore?.send("- Beyond the last part [A](https://example.org/a)\n")
    explore?.finish()
    await paint()
    await settle()

    const cached = await cache.read()
    if (cached === null) {
      throw new Error("nothing was cached")
    }
    const calls = scripted.calls.length
    store.setState({ compact: new Map(), explore: new Map() })
    open().showCached(cached)
    expect(store.getState().compact.get(1)?.parts).toEqual(live ?? [])
    expect(store.getState().explore.get(path)).toEqual({
      bullets: [
        { link: { title: "A", url: "https://example.org/a" }, text: "Beyond the last part" },
      ],
      error: null,
      status: "ready",
    })
    expect(scripted.calls.length).toBe(calls)
  })
})

describe("images", () => {
  const blocks: Block[] = [
    { index: 1, kind: "heading", level: 2, text: "Results" },
    { index: 2, kind: "image", level: 0, src: "https://a.example/chart.png", text: "A chart" },
    { index: 3, kind: "text", level: 0, text: "The chart shows growth." },
  ]
  const fetched: string[] = []
  const images = {
    deadlineMs: 1000,
    decode: async (blob: Blob) => `data:image/jpeg;base64,${btoa(await blob.text())}`,
    fetchImage: (src: string) => {
      fetched.push(src)
      return Promise.resolve(new Blob(["pixels"]))
    },
    fromPage: () => Promise.resolve(null),
  }

  test("nothing is fetched before a request, and each request's mark says how many images it carries", async () => {
    const { marked, scripted, session } = start(blocks, { images })
    await settle()
    expect(fetched).toEqual([])
    const finished = session.outline()
    await settle()
    const [call] = scripted.calls
    expect(call?.request.images).toEqual([`data:image/jpeg;base64,${btoa("pixels")}`])
    expect(fetched).toEqual(["https://a.example/chart.png"])
    expect(marked.find(({ name }) => name === "osz:request-sent")?.facts).toMatchObject({
      images: 1,
      kind: "outline",
    })
    call?.fail(failure("interrupted"))
    await finished
  })
})

const urls = (store: PanelStore): string[] => store.getState().trail.map((node) => node.url)

const isRelated = (call: ScriptedCall): boolean =>
  call.request.instructions === SHARED_CONTEXT &&
  call.request.input.includes(RELATED_TASK_INSTRUCTIONS)

describe("zooming out", () => {
  const blocks = plainPage(4)
  const movements = movementsOver(blocks, 1)

  test("asks once for the pages beside this one, with web search, and puts them in the trail as they come", async () => {
    const { cache, marked, paint, scripted, session, store } = start(blocks)
    // The reader came here from another page, and one of the pages to be found is already known.
    store.setState({
      trail: [
        { gist: null, title: "Before", url: "https://example.org/before" },
        { gist: null, title: "Page", url: KEY.url },
        { gist: null, title: "Later", url: "https://example.net/two" },
      ],
    })
    await cache.writeOutline(movements, NO_EXTRAS)
    session.showCached({ ...NO_EXTRAS, movements })
    await paint()
    expect(scripted.calls.length).toBe(0)

    session.findRelated()
    await settle()
    const [call] = scripted.calls
    expect(call === undefined ? false : isRelated(call)).toBe(true)
    expect(call?.request.webSearch).toBe(true)
    expect(call?.request.content).toContain(KEY.url)
    expect(call?.request.input).toContain("Movement 1")
    expect(store.getState().related.status).toBe("searching")
    session.findRelated()
    await settle()
    expect(scripted.calls.length).toBe(1)

    call?.search()
    call?.send("- One neighbour. [First](https://example.org/one)\n- Ano")
    await paint()
    expect(store.getState().related).toEqual({ error: null, status: "streaming" })
    expect(store.getState().trail[2]).toEqual({
      gist: "One neighbour.",
      related: true,
      title: "First",
      url: "https://example.org/one",
    })
    call?.send(
      "ther. [Second](https://example.net/two)\n- Third. [Third](https://example.org/three#part)\n"
    )
    call?.finish()
    await paint()
    await settle()
    expect(store.getState().related.status).toBe("ready")
    // After the current page, in the order found; the one already known stays where it was.
    expect(urls(store)).toEqual([
      "https://example.org/before",
      KEY.url,
      "https://example.org/one",
      "https://example.org/three",
      "https://example.net/two",
    ])
    expect(marked.flatMap(({ name }) => (name.startsWith("osz:related") ? [name] : []))).toEqual([
      "osz:related-request",
      "osz:related-first-painted",
      "osz:related-complete",
    ])
    expect(marked.find(({ name }) => name === "osz:request-sent")?.facts).toMatchObject({
      images: 0,
      kind: "related",
    })
    const cached = await cache.read()
    expect(cached?.related?.map((page) => page.title)).toEqual(["First", "Second", "Third"])
  })

  test("a stopped search keeps the pages found, ends as cancelled, and zooming out searches again", async () => {
    const { paint, scripted, session, store } = start(blocks)
    await settle()
    session.findRelated()
    await settle()
    scripted.calls[0]?.send("- Kept. [Kept](https://example.org/kept)\n- Half")
    await paint()
    session.stopRelated()
    await settle()
    await paint()
    expect(scripted.calls[0]?.open()).toBe(false)
    expect(store.getState().related).toMatchObject({
      error: { kind: "cancelled" },
      status: "error",
    })
    expect(urls(store)).toEqual([KEY.url, "https://example.org/kept"])
    session.findRelated()
    await settle()
    expect(scripted.calls.length).toBe(2)
    expect(store.getState().related.status).toBe("searching")
  })

  test("a failed request keeps what arrived and is asked again on the next zoom out", async () => {
    const { cache, paint, scripted, session, store } = start(blocks)
    await cache.writeOutline(movements, NO_EXTRAS)
    session.showCached({ ...NO_EXTRAS, movements })
    session.findRelated()
    await settle()
    scripted.calls[0]?.send("- Kept. [Kept](https://example.org/kept)\n- Half")
    scripted.calls[0]?.fail(failure("unavailable"))
    await paint()
    expect(store.getState().related).toMatchObject({
      error: { kind: "unavailable" },
      status: "error",
    })
    expect(urls(store)).toEqual([KEY.url, "https://example.org/kept"])
    const cached = await cache.read()
    expect(cached?.related).toBeNull()

    session.findRelated()
    await settle()
    expect(scripted.calls.length).toBe(2)
    expect(store.getState().related).toEqual({ error: null, status: "searching" })
  })

  test("pages found before the outline is cached are cached with it, and come back without a request", async () => {
    const { cache, open, paint, scripted, session, store } = start(blocks)
    const finished = session.outline()
    await settle()
    const [structure] = scripted.calls
    session.findRelated()
    await settle()
    const related = scripted.calls.find(isRelated)
    related?.send("- A neighbour. [Next](https://example.org/next)\n")
    related?.finish()
    await paint()
    await settle()
    expect(await cache.read()).toBeNull()
    if (structure !== undefined) {
      answerWindow(structure)
    }
    await finished
    await settle()
    const cached = await cache.read()
    if (cached === null) {
      throw new Error("nothing was cached")
    }
    expect(cached.related?.map((page) => page.url)).toEqual(["https://example.org/next"])

    const calls = scripted.calls.length
    // The tab's trail was lost; the cached neighbours rebuild it, without duplicates.
    store.setState({
      related: { error: null, status: "idle" },
      trail: [{ gist: null, title: "Page", url: KEY.url }],
    })
    open().showCached(cached)
    open().showCached(cached)
    expect(store.getState().related.status).toBe("ready")
    expect(urls(store)).toEqual([KEY.url, "https://example.org/next"])
    expect(store.getState().pageCollapsed).toBe(false)
    expect(scripted.calls.length).toBe(calls)
  })
})

const assertPrefixShared = (calls: readonly ScriptedCall[], prefix: RegExp): void => {
  const [first] = calls
  if (first === undefined) {
    throw new Error("expected at least one scripted call")
  }
  for (const call of calls) {
    expect(call.request.instructions).toBe(SHARED_CONTEXT)
    expect(call.request.content).toBe(first.request.content)
    expect(call.request.promptCacheKey).toBe(first.request.promptCacheKey)
    expect(call.request.promptCacheKey).toMatch(prefix)
  }
}

describe("prompt prefix sharing", () => {
  test("outline, gist, and compact share instructions, content, and cache key; explore and related share theirs", async () => {
    const blocks = plainPage(30)
    const { paint, scripted, session, store } = start(blocks)
    const finished = session.outline()
    await settle()

    const [structure] = scripted.calls
    structure?.send("## 1..15 · Part one\n## 16..30 · Part two\n")
    structure?.finish()
    await settle()
    await paint()

    const gistCalls = scripted.calls.filter(isGist)
    expect(gistCalls.length).toBe(2)
    for (const call of gistCalls) {
      call.send("Gist sentence.")
      call.finish()
    }
    await finished
    await paint()

    store.setState({ expanded: new Set([1]) })
    session.syncCompact()
    await settle()
    const compactCall = scripted.calls.find(isCompact)
    compactCall?.send("[1] Point one.\n[2..8] Point two.\n")
    compactCall?.finish()
    await paint()
    await settle()

    store.setState({ exploring: new Set(["1/0.0"]) })
    session.syncExplore()
    await settle()
    const exploreCall = scripted.calls.find(isExplore)
    exploreCall?.send("- Detail. [Ref](https://example.org/ref)\n")
    exploreCall?.finish()

    session.findRelated()
    await settle()
    const relatedCall = scripted.calls.find(isRelated)
    relatedCall?.send("- Neighbour. [Next](https://example.org/next)\n")
    relatedCall?.finish()

    if (structure === undefined || compactCall === undefined) {
      throw new Error("expected structure and compact calls")
    }
    if (exploreCall === undefined || relatedCall === undefined) {
      throw new Error("expected explore and related calls")
    }

    assertPrefixShared([structure, ...gistCalls, compactCall], /^osz:page:[0-9a-f]{16}$/u)
    assertPrefixShared([exploreCall, relatedCall], /^osz:search:[0-9a-f]{16}$/u)
  })
})
