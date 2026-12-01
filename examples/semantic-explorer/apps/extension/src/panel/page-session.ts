import { failure } from "@semantic-explorer/chatgpt/errors"
import type { ChatGPTError } from "@semantic-explorer/chatgpt/errors"
import type { Block } from "@semantic-explorer/outline/block"
import type { CompactEvent } from "@semantic-explorer/outline/compact-parser"
import { planCompactParts } from "@semantic-explorer/outline/compact-parts"
import type { ExploreBullet, ExploreEvent } from "@semantic-explorer/outline/explore-parser"
import type { ExploreRequest } from "@semantic-explorer/outline/explore-prompt"
import { formatRange } from "@semantic-explorer/outline/movement"
import type { BlockRange, CompactParagraph, Movement } from "@semantic-explorer/outline/movement"
import type { OutlineEvent } from "@semantic-explorer/outline/outline-parser"
import type { OutlineWindow } from "@semantic-explorer/outline/outline-prompt"
import type { RelatedPage } from "@semantic-explorer/outline/related-parser"
import { mergeWindowOutlines, planWindows } from "@semantic-explorer/outline/windows"
import type { WindowPlan } from "@semantic-explorer/outline/windows"

import type { CachedPage, PageCacheEntry } from "../cache/page-cache"
import { compactMovement } from "../pipeline/compact-movement"
import type { CompactOutcome } from "../pipeline/compact-movement"
import { exploreBullet } from "../pipeline/explore-bullet"
import { createFrameBatcher } from "../pipeline/frame-batcher"
import type { FrameScheduler } from "../pipeline/frame-batcher"
import { gistMovement } from "../pipeline/gist-movement"
import type { GistOutcome } from "../pipeline/gist-movement"
import { createImageLoader } from "../pipeline/image-loader"
import type { ImageLoaderDeps } from "../pipeline/image-loader"
import type { Limiter } from "../pipeline/limiter"
import { addUsage, NO_USAGE } from "../pipeline/model-stream"
import type { ModelRequest, ModelStream, TokenUsage } from "../pipeline/model-stream"
import { outlineWindow } from "../pipeline/outline-window"
import type { WindowOutcome } from "../pipeline/outline-window"
import type { CallDeps } from "../pipeline/parsed-call"
import { relatedPages } from "../pipeline/related-pages"
import { applyPartEvents, NO_COMPACT } from "./compact-rows"
import type { CompactState } from "./compact-rows"
import {
  childPath,
  isWithin,
  nodeDepth,
  parseExplorePath,
  pointPath,
  sectionOf,
} from "./explore-path"
import type { ExplorePath } from "./explore-path"
import { applyExploreState, SEARCHING } from "./explore-rows"
import type { MarkFacts, MarkName, Marks } from "./marks"
import { applyOutlineEvents, dropWindows, movementOfRow, rowsFromMovements } from "./outline-rows"
import type { GistUpdate, MovementRow, WindowEvents } from "./outline-rows"
import { runStateAfter } from "./status"
import { NO_PAGE } from "./store"
import type { ExploreState, PanelState, PanelStore, RelatedState, RunState } from "./store"
import { insertRelated, withPageGist } from "./trail"

/** How a page is named to the model: by its title and its URL without the fragment. */
export type PageIdentity = { readonly title: string; readonly url: string }

/** What a page session works with. Everything that touches the browser is passed in. */
export type PageSessionDeps = {
  readonly store: PanelStore
  /** The model stream for the settings this session was created under. */
  readonly stream: ModelStream
  /** Shared by every session of the panel, so the bound holds across pages too. */
  readonly limiter: Limiter
  /** The cache entry for this page and model, or null when the cache is switched off. */
  readonly cache: PageCacheEntry | null
  readonly scheduler: FrameScheduler
  readonly marks: Marks
  /** A monotonic clock in milliseconds, such as `performance.now`. */
  readonly now: () => number
  readonly blocks: readonly Block[]
  readonly plan: WindowPlan
  /** False parses each response only once it is complete. See `CallDeps.streaming`. */
  readonly streaming: boolean
  /** How long a request may stay silent before it is given up on. See `CallDeps.idleMs`. */
  readonly idleMs: number
  /** Bounds the explore requests in flight, within `limiter`. */
  readonly exploreSlots: Limiter
  /** Where the page's images come from, for the requests that carry them. */
  readonly images: Omit<ImageLoaderDeps, "signal">
  /** The page's title and URL, which only explore requests send. */
  readonly pageTitle: string
  readonly pageURL: string
}

/**
 * The outline and compact work for one extracted page under one model. A new page, a new model or
 * a sign-out ends the session, which aborts its requests and makes it drop anything that still
 * arrives.
 */
export type PageSession = {
  /** Shows a cached outline and its cached compact renditions. */
  readonly showCached: (page: CachedPage) => void
  /**
   * Outlines the page: one request per window, rows appearing as they stream, and one more
   * request per movement for the windows whose gists are written separately.
   */
  readonly outline: () => Promise<void>
  /**
   * Runs again what failed in the last outline and nothing else: the windows whose outline call
   * failed, and the gist calls that failed in windows that have their headings.
   */
  readonly retryFailed: () => Promise<void>
  /** Requests the points of every final section that is open and has none yet. */
  readonly syncCompact: () => void
  /** Requests again the parts of a movement's compact rendition that failed, and only those. */
  readonly retryCompact: (start: number) => void
  /**
   * Requests the explore bullets of every open node (`exploring`) that has none yet and whose
   * own text is final: a point once its section's points are all written, a bullet once its
   * parent's bullets are. A node opened earlier waits for that and then starts.
   */
  readonly syncExplore: () => void
  /** Asks again for a node whose explore request failed, dropping what lies below it. */
  readonly retryExplore: (path: ExplorePath) => void
  /** Cancels a node's explore request in flight, keeping the bullets that arrived. */
  readonly stopExplore: (path: ExplorePath) => void
  /**
   * Asks for the pages beside this one, unless they were found already or are being found. A
   * request that failed is made again. Zooming out is the only thing that calls it.
   */
  readonly findRelated: () => void
  /** Cancels the search for the pages beside this one, keeping the pages it found. */
  readonly stopRelated: () => void
  /** The pages beside this one, once a search for them completed or the cache had them. */
  readonly relatedFound: () => readonly RelatedPage[] | null
  /**
   * Takes the pages an earlier session of the same page found, so that they are shown, and cached
   * with this session's outline, without searching again. None leaves the session as it is.
   */
  readonly adoptRelated: (pages: readonly RelatedPage[]) => void
  /**
   * Moves the session to another cache entry, for a page whose URL changed under the same
   * content. A finished outline is copied to it; an unfinished one is saved there when it is done.
   * Requests from then on name the page by its new title and URL. Pages found beside it under the
   * old URL were found for that page, so they are not carried over, and a search for them that is
   * still running is stopped.
   */
  readonly rekey: (entry: PageCacheEntry | null, page: PageIdentity) => void
  /**
   * Stops the outline run that is under way: its requests are aborted, what has arrived stays,
   * and the run ends as cancelled, so the rest can be asked for again with `retryFailed`.
   */
  readonly stop: () => void
  /** Ends the session. */
  readonly end: () => void
}

// One thing waiting to be applied to the store in the next frame. Ends of runs, gists and compact
// renditions queue behind the events that precede them, so the store never shows something as
// finished before its last words.
type Pending =
  | (WindowEvents & { readonly kind: "outline" })
  | GistUpdate
  | {
      readonly kind: "compact"
      readonly start: number
      readonly part: number
      readonly events: readonly CompactEvent[]
    }
  | {
      readonly kind: "compact-end"
      readonly start: number
      readonly status: CompactState["status"]
      readonly error: ChatGPTError | null
    }
  | {
      readonly kind: "explore"
      readonly path: ExplorePath
      readonly events: readonly ExploreEvent[]
    }
  | {
      readonly kind: "explore-end"
      readonly path: ExplorePath
      readonly status: ExploreState["status"]
      readonly error: ChatGPTError | null
    }
  | { readonly kind: "related"; readonly pages: readonly RelatedPage[] }
  | { readonly kind: "related-text" }
  | {
      readonly kind: "related-end"
      readonly status: RelatedState["status"]
      readonly error: ChatGPTError | null
    }
  | { readonly kind: "sections-found" }
  | { readonly kind: "run"; readonly run: RunState }

// What a request is for, as `osz:request-sent` names it.
type RequestKind = "outline" | "gist" | "points" | "explore" | "related"

type PaintMark = { readonly name: MarkName; readonly facts: MarkFacts }

// How one window of the last outline stands: its outline call, and the separate gist calls of its
// movements by first block. Inline windows have no gist calls.
type WindowResult = {
  readonly structure: WindowOutcome
  readonly gists: ReadonlyMap<number, GistOutcome>
}

// One movement's compact rendition in the making: its parts, and how each part's call ended.
type CompactJob = {
  readonly controller: AbortController
  readonly movement: Movement
  readonly position: number
  readonly parts: readonly BlockRange[]
  readonly ended: Map<number, CompactOutcome>
}

// Requests about to start: what they show at once, and the calls that make them.
type Starts = { readonly patch: Partial<PanelState>; readonly runs: readonly (() => void)[] }

// A request about to start, and the state it shows while it runs.
type Started<S> = { readonly state: S; readonly run: () => void }

const NO_STARTS: Starts = { patch: {}, runs: [] }

type GistCall = { readonly start: number; readonly ended: Promise<GistOutcome> }

// One node's explore request. Its path is its key; a job no longer in the map was dropped.
type ExploreJob = { readonly controller: AbortController }

// What an explore request is about, once the node's own text is final.
type ExploreSubject = Pick<ExploreRequest, "heading" | "range" | "trail">

// Applies explore items to the nodes they belong to. A node that is no longer in the map was
// dropped after the item was queued, and stays dropped.
const reduceExplore = (
  explore: ReadonlyMap<ExplorePath, ExploreState>,
  items: readonly Pending[]
): ReadonlyMap<ExplorePath, ExploreState> => {
  let next: Map<ExplorePath, ExploreState> | undefined
  for (const item of items) {
    if (item.kind === "explore" || item.kind === "explore-end") {
      const current = (next ?? explore).get(item.path)
      if (current !== undefined) {
        next ??= new Map(explore)
        next.set(
          item.path,
          item.kind === "explore"
            ? applyExploreState(current, item.events)
            : { ...current, error: item.error, status: item.status }
        )
      }
    }
  }
  return next ?? explore
}

// Applies related-pages items to the search's status. The pages go into the trail.
const reduceRelated = (related: RelatedState, items: readonly Pending[]): RelatedState => {
  let { error, status } = related
  for (const item of items) {
    if (item.kind === "related-text" && status === "searching") {
      status = "streaming"
    } else if (item.kind === "related-end") {
      ;({ error, status } = item)
    }
  }
  return status === related.status && error === related.error ? related : { error, status }
}

// The cached points of a section, split into the parts a live session would have asked for. The
// parts are planned from the same blocks, and each point lies in its part's range, so a point has
// the same part and index, and so the same explore path, live and from the cache.
const cachedParts = (
  blocks: readonly Block[],
  range: BlockRange,
  paragraphs: readonly CompactParagraph[]
): CompactParagraph[][] => {
  const parts = planCompactParts(blocks, range)
  const split = parts.map((): CompactParagraph[] => [])
  for (const paragraph of paragraphs) {
    const found = parts.findIndex(
      (part) => paragraph.range.start >= part.start && paragraph.range.start <= part.end
    )
    split[Math.max(found, 0)]?.push(paragraph)
  }
  return split
}

// What the node at `path` is about, once its own text is final: a point once every point of
// its section is written, an explore bullet once all of its parent's bullets are.
const subjectOf = (state: PanelState, path: ExplorePath): ExploreSubject | null => {
  const parsed = parseExplorePath(path)
  if (parsed === null || state.compact.get(parsed.start)?.status !== "ready") {
    return null
  }
  const row = state.outline.rows.get(parsed.start)
  const point = state.compact.get(parsed.start)?.parts[parsed.part]?.[parsed.index]
  if (row === undefined || point === undefined) {
    return null
  }
  const trail = [point.text]
  let parent = pointPath(parsed.start, parsed.part, parsed.index)
  for (const index of parsed.bullets) {
    const above = state.explore.get(parent)
    const bullet = above?.bullets[index]
    if (above?.status !== "ready" || bullet === undefined) {
      return null
    }
    trail.push(bullet.text)
    parent = childPath(parent, index)
  }
  return { heading: row.heading, range: point.range, trail }
}

/**
 * Whether the node at `path` lies below a failure: its section's points, or the explore result of
 * one of its ancestors, ended in an error. Such a node cannot start until that is retried, and a
 * retry drops it, so it is not opened.
 */
export const belowFailure = (state: PanelState, path: ExplorePath): boolean => {
  const parsed = parseExplorePath(path)
  if (parsed === null || state.compact.get(parsed.start)?.status === "error") {
    return parsed !== null
  }
  let parent = pointPath(parsed.start, parsed.part, parsed.index)
  for (const index of parsed.bullets) {
    if (state.explore.get(parent)?.status === "error") {
      return true
    }
    parent = childPath(parent, index)
  }
  return false
}

const reduce = (state: PanelState, items: readonly Pending[]): Partial<PanelState> => {
  const updates: (WindowEvents | GistUpdate)[] = []
  let compact: Map<number, CompactState> | undefined
  let { run } = state

  let { sectionsFound } = state

  for (const item of items) {
    if (item.kind === "run") {
      ;({ run } = item)
    } else if (item.kind === "sections-found") {
      sectionsFound = true
    } else if (
      item.kind === "explore" ||
      item.kind === "explore-end" ||
      item.kind === "related" ||
      item.kind === "related-text" ||
      item.kind === "related-end"
    ) {
      // Applied together below.
    } else if (item.kind === "compact" || item.kind === "compact-end") {
      compact ??= new Map(state.compact)
      const current = compact.get(item.start) ?? NO_COMPACT
      compact.set(
        item.start,
        item.kind === "compact"
          ? applyPartEvents(current, item.part, item.events)
          : { ...current, error: item.error, status: item.status }
      )
    } else {
      updates.push(item)
    }
  }

  return {
    compact: compact ?? state.compact,
    explore: reduceExplore(state.explore, items),
    outline: applyOutlineEvents(state.outline, updates),
    related: reduceRelated(state.related, items),
    run,
    sectionsFound,
  }
}

const collect = async (calls: readonly GistCall[]): Promise<Map<number, GistOutcome>> => {
  const ended = await Promise.all(
    calls.map(async (call): Promise<[number, GistOutcome]> => [call.start, await call.ended])
  )

  return new Map(ended)
}

const usageOf = (result: WindowResult): TokenUsage => {
  let usage = result.structure.ok ? result.structure.usage : NO_USAGE
  for (const gist of result.gists.values()) {
    usage = gist.ok ? addUsage(usage, gist.usage) : usage
  }
  return usage
}

// A window's movements with the gists its separate calls wrote filled in.
const movementsOf = (result: WindowResult): readonly Movement[] =>
  result.structure.ok
    ? result.structure.movements.map((movement) => {
        const gist = result.gists.get(movement.range.start)
        return gist?.ok === true ? { ...movement, gist: gist.gist } : movement
      })
    : []

/** Creates the session for one extracted page. Creating it starts nothing. */
export const createPageSession = (deps: PageSessionDeps): PageSession => {
  const { blocks, exploreSlots, idleMs, limiter, marks, now, plan } = deps
  const { scheduler, store, stream, streaming } = deps
  const controller = new AbortController()
  const { signal } = controller
  const loadImages = createImageLoader({ ...deps.images, signal })
  const callDeps: CallDeps = { blocks, idleMs, limiter, loadImages, now, signal, stream, streaming }
  let { cache } = deps
  // The outline as cached, once there is one: what `rekey` copies to another entry.
  let finished: CachedPage | null = null
  const results = new Map<number, WindowResult>()
  const compactJobs = new Map<number, CompactJob>()
  // The windows whose outline call has ended well, so every one of their rows has its heading
  // and its final range, with how many movements each has.
  const structured = new Map<number, number>()
  // A retelling can finish while another outline window is still streaming.
  let pendingCompact: Map<string, readonly CompactParagraph[]> | null = new Map()
  // Likewise an explore result. Both are null once the outline is cached.
  let pendingExplore: Map<ExplorePath, readonly ExploreBullet[]> | null = new Map()
  // The first blocks of rows the parser opened that the next frame has yet to put in the store.
  const arriving = new Set<number>()
  // The pages beside this one, when they were found before the outline was cached.
  let pendingRelated: readonly RelatedPage[] | null = null
  let relatedJob: AbortController | null = null
  // The node the next page found beside this one goes after: this page, then the last one found.
  let relatedAfter = deps.pageURL
  // The page as requests name it, which a URL change under the same content moves.
  let identity: PageIdentity = { title: deps.pageTitle, url: deps.pageURL }
  const depsFor = (callSignal: AbortSignal): CallDeps => ({
    ...callDeps,
    page: identity,
    signal: callSignal,
  })
  // The pages beside this one, once complete.
  let foundRelated: readonly RelatedPage[] | null = null
  // The outline's sentence on the whole page, from the first window's page line.
  let pageGist = ""

  // Keeps complete related pages: with the cached outline, or for it when it is done.
  const keepRelated = async (pages: readonly RelatedPage[]): Promise<void> => {
    foundRelated = pages
    if (pendingExplore === null) {
      if (finished !== null) {
        finished = { ...finished, related: pages }
        await cache?.writeRelated(pages, finished.revision)
      }
    } else {
      pendingRelated = pages
    }
  }
  const exploreJobs = new Map<ExplorePath, ExploreJob>()
  let windows: readonly OutlineWindow[] = []
  // Aborted to stop a run without ending the session, and replaced for the next run.
  let stopping = new AbortController()
  let paintMarks: PaintMark[] = []
  let rowSeen = false
  let gistSeen = false
  let headingsMarked = false

  const markPainted = (due: readonly PaintMark[]): void => {
    if (signal.aborted) {
      return
    }
    for (const { facts, name } of due) {
      marks.mark(name, facts)
    }
  }

  // Every request leaves `osz:request-sent` as it goes out, with how many images it carries, so a
  // test can match the marks against the request bodies.
  const noteSent = (kind: RequestKind, request: ModelRequest, facts: MarkFacts): void => {
    marks.mark("osz:request-sent", { ...facts, images: request.images?.length ?? 0, kind })
  }

  // The 1-based place of the row at `start` among the rows on screen. A row opened since the last
  // frame is not in the store yet, and a gist request made at the end of a stream can leave before
  // that frame: its rows, and the rows arriving with it, are counted from what the parser reported.
  const positionOf = (start: number): number => {
    const { keys } = store.getState().outline
    const shown = keys.indexOf(start)
    if (shown !== -1) {
      return shown + 1
    }
    const before = (other: number): boolean => other < start
    return keys.filter(before).length + [...arriving].filter(before).length + 1
  }

  // Runs the compact calls for the parts of `job` at `indices`, then settles the rendition from
  // every part's outcome, the ones that ended earlier included.
  const retellParts = async (job: CompactJob, indices: readonly number[]): Promise<void> => {
    const { movement, parts, position } = job
    const { start } = movement.range
    const compactSignal = AbortSignal.any([signal, job.controller.signal])
    let requested = false
    let painted = false
    const ended = await Promise.all(
      indices.map(async (index): Promise<[number, CompactOutcome]> => {
        const outcome = await compactMovement(
          depsFor(compactSignal),
          movement,
          parts[index] ?? movement.range,
          {
            events: (events) => {
              if (compactSignal.aborted) {
                return
              }
              // A paragraph opens with its range before any of its words arrive, and it closes
              // only when the next one opens, so the first text is what a reader first sees.
              if (!painted && events.some((event) => event.type === "text")) {
                painted = true
                paintMarks.push({
                  facts: { movement: position },
                  name: "osz:compact-first-painted",
                })
              }
              batcher.add({ events, kind: "compact", part: index, start })
            },
            firstDelta: () => {
              // Nothing to mark: the first painted paragraph is what a reader waits for.
            },
            requestSent: (request) => {
              noteSent("points", request, { movement: position })
              if (!requested) {
                requested = true
                marks.mark("osz:compact-request", { movement: position, parts: indices.length })
              }
            },
          }
        )
        return [index, outcome]
      })
    )
    if (compactSignal.aborted) {
      return
    }
    for (const [index, outcome] of ended) {
      job.ended.set(index, outcome)
    }
    const outcomes = [...job.ended.values()]
    const run = runStateAfter(outcomes)
    if (run?.state === "error") {
      batcher.add({ error: run.error, kind: "compact-end", start, status: "error" })
    }
    if (run?.state !== "ready") {
      return
    }
    let cachedInputTokens = 0
    let outputTokens = 0
    for (const outcome of outcomes) {
      cachedInputTokens += outcome.ok ? outcome.usage.cachedInputTokens : 0
      outputTokens += outcome.ok ? outcome.usage.outputTokens : 0
    }
    const paragraphs = parts.flatMap((_, index) => {
      const outcome = job.ended.get(index)
      return outcome?.ok === true ? outcome.paragraphs : []
    })
    if (!paragraphs.some((paragraph) => paragraph.text.trim() !== "")) {
      job.ended.clear()
      batcher.add({
        error: failure("invalid-response"),
        kind: "compact-end",
        start,
        status: "error",
      })
      return
    }
    marks.mark("osz:compact-complete", {
      cachedInputTokens,
      movement: position,
      outputTokens,
      parts: parts.length,
    })
    batcher.add({ error: null, kind: "compact-end", start, status: "ready" })
    if (pendingCompact === null) {
      if (finished !== null) {
        const compact = { ...finished.compact, [formatRange(movement.range)]: paragraphs }
        finished = { ...finished, compact }
        await cache?.writeCompact(movement.range, paragraphs, finished.revision)
      }
    } else {
      pendingCompact.set(formatRange(movement.range), paragraphs)
    }
  }

  // Takes on a row's points: its job, and the state to show while they arrive. The requests are
  // made by `run`, once that state has been written.
  const beginCompact = (row: MovementRow): Started<CompactState> => {
    const position = positionOf(row.start)
    const movement = movementOfRow(row, position)
    // A long movement is retold in several parts at once, each a request of its own.
    const parts = planCompactParts(blocks, movement.range)
    const job: CompactJob = {
      controller: new AbortController(),
      ended: new Map(),
      movement,
      parts,
      position,
    }
    compactJobs.set(row.start, job)
    return {
      run: () => {
        void retellParts(
          job,
          parts.map((_, index) => index)
        )
      },
      state: { error: null, parts: parts.map(() => []), status: "streaming" },
    }
  }

  // Runs again only the parts of a failed rendition that did not finish; the rest stay on screen.
  const retryCompact = (start: number): void => {
    const job = compactJobs.get(start)
    if (job === undefined || store.getState().compact.get(start)?.status !== "error") {
      return
    }
    const missing = job.parts.flatMap((_, index) =>
      job.ended.get(index)?.ok === true ? [] : [index]
    )
    store.setState((state) => {
      const current = state.compact.get(start) ?? NO_COMPACT
      const kept = current.parts.map((paragraphs, index) =>
        missing.includes(index) ? [] : paragraphs
      )
      // The points of the parts written again are new points, so a node opened on an old one
      // must not ask about the new one at its place.
      const rewritten = (path: ExplorePath): boolean => {
        const parsed = parseExplorePath(path)
        return parsed?.start === start && missing.includes(parsed.part)
      }
      return {
        ...dropExplore(state, rewritten),
        compact: new Map(state.compact).set(start, {
          error: null,
          parts: kept,
          status: "streaming",
        }),
      }
    })
    void retellParts(job, missing)
  }

  // The points to ask for now: of every final section that is open and has none. Until a row is
  // final its last block can still move, and the retelling is built from its range. It need not
  // wait for the gist, which only orients the retelling.
  const compactStarts = (state: PanelState): Starts => {
    const { compact, expanded, outline } = state
    let next: Map<number, CompactState> | undefined
    const runs: (() => void)[] = []
    for (const start of expanded) {
      const row = outline.rows.get(start)
      if (row?.final === true && (compact.get(start)?.status ?? "idle") === "idle") {
        const begun = beginCompact(row)
        next ??= new Map(compact)
        next.set(start, begun.state)
        runs.push(begun.run)
      }
    }
    return next === undefined ? NO_STARTS : { patch: { compact: next }, runs }
  }

  const runExplore = async (
    path: ExplorePath,
    job: ExploreJob,
    subject: ExploreSubject
  ): Promise<void> => {
    const exploreSignal = AbortSignal.any([signal, job.controller.signal])
    // The depth of the bullets this request writes, as the tree shows them.
    const depth = nodeDepth(path) + 1
    let painted = false
    const outcome = await exploreBullet(
      { ...depsFor(exploreSignal), exploreSlots },
      { ...subject, pageTitle: identity.title, pageURL: identity.url },
      {
        events: (events) => {
          if (exploreSignal.aborted) {
            return
          }
          if (!painted && events.some((event) => event.type === "text")) {
            painted = true
            paintMarks.push({ facts: { depth }, name: "osz:explore-first-painted" })
          }
          batcher.add({ events, kind: "explore", path })
        },
        firstDelta: () => {
          // Nothing to mark: the first painted bullet is what a reader waits for.
        },
        requestSent: (request) => {
          noteSent("explore", request, { depth })
          marks.mark("osz:explore-request", { depth })
        },
      }
    )
    if (signal.aborted || exploreJobs.get(path) !== job) {
      return
    }
    if (!outcome.ok) {
      // A stopped request ends here too: what was typed stays, as a failure that can be retried.
      batcher.add({ events: outcome.kept, kind: "explore", path })
      batcher.add({ error: outcome.error, kind: "explore-end", path, status: "error" })
      return
    }
    marks.mark("osz:explore-complete", {
      bullets: outcome.bullets.length,
      cachedInputTokens: outcome.usage.cachedInputTokens,
      depth,
      outputTokens: outcome.usage.outputTokens,
    })
    batcher.add({ error: null, kind: "explore-end", path, status: "ready" })
    if (pendingExplore === null) {
      if (finished !== null) {
        finished = { ...finished, explore: { ...finished.explore, [path]: outcome.bullets } }
        await cache?.writeExplore(path, outcome.bullets, finished.revision)
      }
    } else {
      pendingExplore.set(path, outcome.bullets)
    }
  }

  // The explore requests to make now: of every open node that has none and whose own text is
  // final.
  const exploreStarts = (state: PanelState): Starts => {
    let next: Map<ExplorePath, ExploreState> | undefined
    const runs: (() => void)[] = []
    for (const path of state.exploring) {
      const subject =
        (state.explore.get(path)?.status ?? "idle") === "idle" ? subjectOf(state, path) : null
      if (subject !== null) {
        const job: ExploreJob = { controller: new AbortController() }
        exploreJobs.set(path, job)
        next ??= new Map(state.explore)
        next.set(path, SEARCHING)
        runs.push(() => {
          void runExplore(path, job, subject)
        })
      }
    }
    return next === undefined ? NO_STARTS : { patch: { explore: next }, runs }
  }

  // Writes what starting requests shows in one store update, then makes the requests.
  const startAll = (starting: (state: PanelState) => Starts): void => {
    const starts = starting(store.getState())
    if (starts !== NO_STARTS) {
      store.setState(starts.patch)
    }
    for (const run of starts.runs) {
      run()
    }
  }

  const syncCompact = (): void => startAll(compactStarts)

  const syncExplore = (): void => startAll(exploreStarts)

  // The explore state without the nodes `dropped` names, open or not, and their requests.
  const dropExplore = (
    state: PanelState,
    dropped: (path: ExplorePath) => boolean
  ): Pick<PanelState, "explore" | "exploring"> => {
    for (const [path, job] of exploreJobs) {
      if (dropped(path)) {
        job.controller.abort()
        exploreJobs.delete(path)
        pendingExplore?.delete(path)
      }
    }
    const explore = new Map(state.explore)
    for (const path of state.explore.keys()) {
      if (dropped(path)) {
        explore.delete(path)
      }
    }
    return { explore, exploring: new Set([...state.exploring].filter((path) => !dropped(path))) }
  }

  const findRelated = async (): Promise<void> => {
    const { outline, related } = store.getState()
    if (related.status !== "idle" && related.status !== "error") {
      return
    }
    const job = new AbortController()
    relatedJob = job
    const relatedSignal = AbortSignal.any([signal, job.signal])
    relatedAfter = identity.url
    store.setState({ related: { error: null, status: "searching" } })
    // The finished sections stand in for the page; before there are any, its opening text does.
    const sections = outline.keys.flatMap((key) => {
      const row = outline.rows.get(key)
      return row?.final === true ? [{ gist: row.gist, heading: row.heading }] : []
    })
    let painted = false
    const outcome = await relatedPages(
      { ...depsFor(relatedSignal), exploreSlots },
      { pageTitle: identity.title, pageURL: identity.url, sections },
      {
        events: (pages) => {
          if (relatedSignal.aborted) {
            return
          }
          if (!painted) {
            painted = true
            paintMarks.push({ facts: {}, name: "osz:related-first-painted" })
          }
          batcher.add({ kind: "related", pages })
        },
        firstDelta: () => {
          if (!relatedSignal.aborted) {
            batcher.add({ kind: "related-text" })
          }
        },
        requestSent: (request) => {
          noteSent("related", request, {})
          marks.mark("osz:related-request")
        },
      }
    )
    if (signal.aborted || relatedJob !== job) {
      return
    }
    if (!outcome.ok) {
      batcher.add({ kind: "related", pages: outcome.kept })
      batcher.add({ error: outcome.error, kind: "related-end", status: "error" })
      return
    }
    marks.mark("osz:related-complete", {
      cachedInputTokens: outcome.usage.cachedInputTokens,
      outputTokens: outcome.usage.outputTokens,
      pages: outcome.pages.length,
    })
    batcher.add({ error: null, kind: "related-end", status: "ready" })
    await keepRelated(outcome.pages)
  }

  // The trail with the pages beside this one that arrived in `items`, and with this page's gist
  // when the outline's page line is among them.
  const insertFound = (state: PanelState, items: readonly Pending[]): Partial<PanelState> => {
    const found = items.flatMap((item) => (item.kind === "related" ? item.pages : []))
    const gists = items.flatMap((item) =>
      item.kind === "outline" && item.window === 1
        ? item.events.flatMap((event) => (event.type === "page" ? [event.gist] : []))
        : []
    )
    if (found.length === 0 && gists.length === 0) {
      return {}
    }
    const inserted = insertRelated(state.trail, relatedAfter, found, state.currentURL)
    relatedAfter = inserted.after
    return { trail: withPageGist(inserted.trail, identity.url, gists.at(-1) ?? "") }
  }

  const batcher = createFrameBatcher<Pending>(scheduler, (items) => {
    // A session that has ended must not write into the page that replaced it.
    if (signal.aborted) {
      return
    }
    // A closed row can be retold, and finished points or bullets can be explored: what that
    // starts is shown in the same write as what led to it, and the requests follow it.
    const closed = items.some(
      (item) => item.kind === "outline" && item.events.some((event) => event.type === "close")
    )
    const ended = items.some((item) => item.kind === "compact-end" || item.kind === "explore-end")
    const state = store.getState()
    const next = { ...state, ...reduce(state, items), ...insertFound(state, items) }
    const compactStarted = closed ? compactStarts(next) : NO_STARTS
    const exploreStarted = ended ? exploreStarts({ ...next, ...compactStarted.patch }) : NO_STARTS
    store.setState({ ...next, ...compactStarted.patch, ...exploreStarted.patch })
    arriving.clear()
    for (const run of [...compactStarted.runs, ...exploreStarted.runs]) {
      run()
    }
    if (paintMarks.length > 0) {
      // What was just applied is painted when this frame ends, which is before the next task.
      const due = paintMarks
      paintMarks = []
      scheduler.macrotask(() => markPainted(due))
    }
  })

  const noteGistText = (window: number): void => {
    if (!gistSeen) {
      gistSeen = true
      paintMarks.push({ facts: { window }, name: "osz:first-gist-painted" })
    }
  }

  // Writes one movement's gist with a call of its own. It can only start once the movement has
  // closed, because the call reads the movement's blocks and the last one is not final before.
  const runGist = async (
    movement: Movement,
    window: number,
    gistSignal: AbortSignal
  ): Promise<GistOutcome> => {
    const { start } = movement.range
    const outcome = await gistMovement(depsFor(gistSignal), movement, {
      events: (texts) => {
        if (gistSignal.aborted) {
          return
        }
        noteGistText(window)
        batcher.add({ delta: texts.join(""), kind: "gist", start })
      },
      firstDelta: () => {
        // Nothing to mark per gist; the first gist painted is marked once for the run.
      },
      requestSent: (request) => noteSent("gist", request, { movement: positionOf(start) }),
    })
    if (!gistSignal.aborted) {
      batcher.add({ gist: outcome.ok ? outcome.gist : null, kind: "gist-end", start })
    }
    return outcome
  }

  const noteStructured = (window: OutlineWindow, movements: number): void => {
    structured.set(window.part, movements)
    if (!headingsMarked && structured.size === windows.length) {
      headingsMarked = true
      let total = 0
      for (const count of structured.values()) {
        total += count
      }
      marks.mark("osz:headings-complete", { movements: total, windows: windows.length })
      // Shown with the rows still waiting for the next frame, not before them.
      batcher.add({ kind: "sections-found" })
    }
  }

  const runWindow = async (window: OutlineWindow): Promise<WindowResult> => {
    // Gist calls belong to this attempt at the window. If its outline call fails, the window is
    // run again from the start, and gists still arriving for the old rows must not land on the new.
    const attempt = new AbortController()
    const runSignal = AbortSignal.any([signal, stopping.signal])
    const gistSignal = AbortSignal.any([runSignal, attempt.signal])
    const gistCalls: GistCall[] = []
    const structure = await outlineWindow(depsFor(runSignal), window, {
      events: (events: readonly OutlineEvent[], receivedAt) => {
        if (!rowSeen && events.some((event) => event.type === "open")) {
          rowSeen = true
          marks.mark("osz:first-row-chunk", { window: window.part }, receivedAt)
          paintMarks.push({ facts: { window: window.part }, name: "osz:first-row-painted" })
        }
        if (events.some((event) => event.type === "gist")) {
          noteGistText(window.part)
        }
        for (const event of events) {
          if (event.type === "open") {
            arriving.add(event.range.start)
          }
        }
        for (const event of events) {
          if (event.type === "page" && window.part === 1) {
            pageGist = event.gist
          }
        }
        batcher.add({ events, gists: window.gists, kind: "outline", window: window.part })
        for (const event of events) {
          if (window.gists === "separate" && event.type === "close" && event.movement.gist === "") {
            gistCalls.push({
              ended: runGist(event.movement, window.part, gistSignal),
              start: event.movement.range.start,
            })
          }
        }
      },
      firstDelta: () => marks.mark("osz:first-delta", { window: window.part }),
      requestSent: (request) => noteSent("outline", request, { window: window.part }),
    })
    if (!structure.ok) {
      attempt.abort()
      const gists = await collect(gistCalls)
      if (!signal.aborted) {
        batcher.add({
          events: structure.kept,
          gists: window.gists,
          kind: "outline",
          window: window.part,
        })
        for (const [start, gist] of gists) {
          batcher.add({ gist: gist.ok ? gist.gist : null, kind: "gist-end", start })
        }
        // What was still being written when the stream was cut off is closed here. A gist cut
        // off with it comes back empty, and the words of it already on screen are taken away.
        for (const event of structure.kept) {
          if (event.type === "close" && event.movement.gist === "") {
            batcher.add({ gist: null, kind: "gist-end", start: event.movement.range.start })
          }
        }
      }
      return { gists, structure }
    }
    noteStructured(window, structure.movements.length)
    const gists = await collect(gistCalls)
    if (stopping.signal.aborted && !signal.aborted) {
      // A stopped run's gist calls end without a word to their rows, which must stop waiting.
      for (const [start, gist] of gists) {
        if (!gist.ok) {
          batcher.add({ gist: null, kind: "gist-end", start })
        }
      }
    }
    if (window.gists === "inline") {
      for (const { gist, range } of structure.movements) {
        if (gist === "") {
          gists.set(range.start, { error: failure("invalid-response"), ok: false })
          batcher.add({ gist: null, kind: "gist-end", start: range.start })
        }
      }
    }
    return { gists, structure }
  }

  // Runs again the gist calls that failed in a window whose outline call succeeded.
  const retryGists = async (window: OutlineWindow, result: WindowResult): Promise<WindowResult> => {
    const missing = movementsOf(result).filter(
      (movement) => result.gists.get(movement.range.start)?.ok === false
    )
    store.setState((state) => ({
      outline: applyOutlineEvents(
        state.outline,
        missing.map(({ range }) => ({
          kind: "gist-restart",
          start: range.start,
        }))
      ),
    }))
    const again = await collect(
      missing.map((movement) => ({
        ended: runGist(movement, window.part, AbortSignal.any([signal, stopping.signal])),
        start: movement.range.start,
      }))
    )
    if (stopping.signal.aborted && !signal.aborted) {
      // Stopped: as on the first attempt, the rows stop waiting, and their partial words go.
      for (const [start, gist] of again) {
        if (!gist.ok) {
          batcher.add({ gist: null, kind: "gist-end", start })
        }
      }
    }
    return { gists: new Map([...result.gists, ...again]), structure: result.structure }
  }

  const finishRun = (): void => {
    const ended = windows.flatMap((window) => results.get(window.part) ?? [])
    // A run the reader stopped ends as cancelled, which is an error they can retry from. One
    // abandoned because the session ended never gets here.
    const state: RunState | null = stopping.signal.aborted
      ? { error: failure("cancelled"), state: "error" }
      : runStateAfter(ended.flatMap((result) => [result.structure, ...result.gists.values()]))
    if (state === null) {
      return
    }
    if (state.state === "ready") {
      const movements = mergeWindowOutlines(ended.map(movementsOf))
      let usage = NO_USAGE
      for (const result of ended) {
        usage = addUsage(usage, usageOf(result))
      }
      marks.mark("osz:outline-complete", {
        cached: false,
        cachedInputTokens: usage.cachedInputTokens,
        inputTokens: usage.inputTokens,
        movements: movements.length,
        outputTokens: usage.outputTokens,
        windows: windows.length,
      })
      paintMarks.push({ facts: { movements: movements.length }, name: "osz:outline-painted" })
      finished = {
        compact: Object.fromEntries(pendingCompact ?? []),
        explore: Object.fromEntries(pendingExplore ?? []),
        gist: pageGist,
        movements,
        related: pendingRelated,
        revision: crypto.randomUUID(),
      }
      void cache?.writeOutline(movements, finished)
      pendingCompact = null
      pendingExplore = null
      pendingRelated = null
    }
    batcher.add({ kind: "run", run: state })
  }

  // Runs `wanted` windows: from the start, or only their failed gists when they have headings.
  const runWindows = async (wanted: readonly OutlineWindow[]): Promise<void> => {
    stopping = new AbortController()
    store.setState({ run: { state: "outlining" } })
    const ended = await Promise.all(
      wanted.map((window) => {
        const before = results.get(window.part)
        return before?.structure.ok === true ? retryGists(window, before) : runWindow(window)
      })
    )
    if (signal.aborted) {
      return
    }
    for (const [position, window] of wanted.entries()) {
      const result = ended[position]
      if (result !== undefined) {
        results.set(window.part, result)
      }
    }
    finishRun()
  }

  const isComplete = (window: OutlineWindow): boolean => {
    const result = results.get(window.part)
    return result?.structure.ok === true && [...result.gists.values()].every((gist) => gist.ok)
  }

  return {
    end: () => controller.abort(),
    stop: () => stopping.abort(),
    outline: () => {
      windows = planWindows(blocks, plan)
      finished = null
      results.clear()
      structured.clear()
      compactJobs.clear()
      rowSeen = false
      gistSeen = false
      headingsMarked = false
      store.setState({ sectionsFound: false })
      limiter.resetPeak()
      return runWindows(windows)
    },
    rekey: (entry, page) => {
      const moved = page.url !== identity.url
      identity = page
      if (moved) {
        relatedJob?.abort()
        relatedJob = null
        foundRelated = null
        pendingRelated = null
        finished = finished === null ? null : { ...finished, related: null }
        store.setState({ related: NO_PAGE.related })
      }
      cache = entry
      if (finished !== null) {
        void entry?.writeOutline(finished.movements, finished)
      }
    },
    retryCompact,
    retryFailed: () => {
      if (signal.aborted || store.getState().run.state !== "error") {
        return Promise.resolve()
      }
      batcher.flush()
      const unfinished = windows.filter((window) => !isComplete(window))
      // Only a window whose outline call failed loses its rows; a missing gist keeps its row.
      const restarted = unfinished.flatMap((window) =>
        results.get(window.part)?.structure.ok === true ? [] : [window.part]
      )
      for (const part of restarted) {
        structured.delete(part)
      }
      store.setState((state) => {
        const outline = dropWindows(state.outline, restarted)
        const compact = new Map(state.compact)
        // A section that is written again starts closed, like any section newly shown: a row
        // arriving at the same place must not ask for its points because the old one was open.
        const expanded = new Set(state.expanded)
        // Its explored nodes go with it, for the same reason.
        const pruned = dropExplore(state, (path) => {
          const section = sectionOf(path)
          return section !== null && !outline.rows.has(section)
        })
        for (const start of state.outline.keys) {
          if (!outline.rows.has(start)) {
            const job = compactJobs.get(start)
            job?.controller.abort()
            if (job !== undefined && pendingCompact !== null) {
              pendingCompact.delete(formatRange(job.movement.range))
            }
            compact.delete(start)
            compactJobs.delete(start)
            expanded.delete(start)
          }
        }
        return { ...pruned, compact, expanded, outline }
      })
      return runWindows(unfinished)
    },
    showCached: (page) => {
      pendingCompact = null
      pendingExplore = null
      finished = page
      const outline = rowsFromMovements(page.movements)
      const compact = new Map<number, CompactState>()
      for (const row of outline.rows.values()) {
        const range = { end: row.end, start: row.start }
        const paragraphs = page.compact[formatRange(range)]
        if (paragraphs !== undefined) {
          const parts = cachedParts(blocks, range, paragraphs)
          compact.set(row.start, { error: null, parts, status: "ready" })
        }
      }
      const explore = new Map<ExplorePath, ExploreState>()
      for (const [path, bullets] of Object.entries(page.explore)) {
        explore.set(path, { bullets, error: null, status: "ready" })
      }
      // Restored with the page's node expanded: the reader sees the page they came back to.
      // Its neighbours rebuild the trail around it, when the tab's trail was lost.
      const neighbours = page.related ?? []
      foundRelated = page.related
      store.setState((state) => ({
        compact,
        explore,
        outline,
        related: page.related === null ? NO_PAGE.related : { error: null, status: "ready" },
        run: { state: "ready" },
        trail: withPageGist(
          insertRelated(state.trail, identity.url, neighbours, state.currentURL).trail,
          identity.url,
          page.gist
        ),
      }))
      marks.mark("osz:outline-complete", {
        cached: true,
        cachedInputTokens: 0,
        inputTokens: 0,
        movements: page.movements.length,
        outputTokens: 0,
        windows: 0,
      })
      // Set outside a frame, so the paint to wait for is the next frame's.
      scheduler.frame(() => {
        scheduler.macrotask(() => {
          if (!signal.aborted) {
            marks.mark("osz:outline-painted", { movements: page.movements.length })
          }
        })
      })
      syncCompact()
      syncExplore()
    },
    stopExplore: (path) => {
      const { explore, exploring } = store.getState()
      const status = explore.get(path)?.status ?? "idle"
      if (status === "searching" || status === "streaming") {
        exploreJobs.get(path)?.controller.abort()
      } else if (status === "idle" && exploring.has(path)) {
        // Opened, and waiting for its own text to be final: closing it is what stops the request
        // it was waiting to make.
        const closed = new Set(exploring)
        closed.delete(path)
        store.setState({ exploring: closed })
      }
    },
    retryExplore: (path) => {
      if (store.getState().explore.get(path)?.status !== "error") {
        return
      }
      batcher.flush()
      store.setState((state) => {
        const pruned = dropExplore(state, (other) => isWithin(other, path))
        return { explore: pruned.explore, exploring: new Set(pruned.exploring).add(path) }
      })
      syncExplore()
    },
    findRelated: () => {
      void findRelated()
    },
    adoptRelated: (pages) => {
      if (pages.length === 0 || store.getState().related.status !== "idle") {
        return
      }
      store.setState((state) => ({
        related: { error: null, status: "ready" },
        trail: insertRelated(state.trail, identity.url, pages, state.currentURL).trail,
      }))
      void keepRelated(pages)
    },
    relatedFound: () => foundRelated,
    stopRelated: () => {
      const { status } = store.getState().related
      if (status === "searching" || status === "streaming") {
        relatedJob?.abort()
      }
    },
    syncCompact,
    syncExplore,
  }
}
