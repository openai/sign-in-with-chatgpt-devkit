/**
 * Everything the panel does: it follows a tab, reads the page, shows a cached outline or runs a
 * new one, and carries out what the user asks. State goes into the store; the browser is reached
 * from here and nowhere else in the panel.
 */
import { failure } from "@semantic-explorer/chatgpt/errors"
import type { ChatGPTError } from "@semantic-explorer/chatgpt/errors"
import type { Model } from "@semantic-explorer/chatgpt/models"
import { createSDK } from "@semantic-explorer/chatgpt/sdk"
import type { SessionStatus } from "@semantic-explorer/chatgpt/session"
import { preferArxivHTML } from "@semantic-explorer/outline/arxiv-url"
import type { RelatedPage } from "@semantic-explorer/outline/related-parser"
import { DEFAULT_WINDOW_PLAN } from "@semantic-explorer/outline/windows"

import { createExtensionSession, extensionFetch, webLock } from "../auth/extension-session"
import { signInStatusRecord } from "../auth/sign-in-status"
import { CLICK_FRESH_MS, clickRecord } from "../background/click-record"
import type { ClickRecord } from "../background/click-record"
import { sendToWorker } from "../background/worker-protocol"
import { createPageCache, pageURL } from "../cache/page-cache"
import type { PageCacheEntry } from "../cache/page-cache"
import { PROMPT_VERSION } from "../cache/prompt-version"
import {
  onContentEvent,
  requestExtraction,
  requestImage,
  requestScrollTo,
  setScrollSync,
} from "../messages"
import type { ExtractResponse } from "../messages"
import { MAX_CONCURRENT_EXPLORES } from "../pipeline/explore-bullet"
import { IMAGE_DEADLINE_MS } from "../pipeline/image-loader"
import { createLimiter } from "../pipeline/limiter"
import { NO_USAGE } from "../pipeline/model-stream"
import type { ModelStream, TokenUsage } from "../pipeline/model-stream"
import { STREAM_IDLE_MS } from "../pipeline/parsed-call"
import { createSDKStream } from "../pipeline/sdk-stream"
import { resolveSettings } from "../settings/settings"
import type { ResolvedSettings, SavedSettings } from "../settings/settings"
import {
  modelListRecord,
  refreshModelList,
  savedSettingsRecord,
  writeSetting,
} from "../settings/settings-storage"
import { recordUsage, tokensOf, usageRecord } from "../settings/usage-storage"
import { localArea, sessionArea } from "../storage/areas"
import { createBrowserScheduler } from "./browser-scheduler"
import type { ExplorePath } from "./explore-path"
import { createMarks } from "./marks"
import { decodeImage, fetchImage } from "./page-images"
import { belowFailure, createPageSession } from "./page-session"
import type { PageSession } from "./page-session"
import { awaitPage, readPage, showsPDF } from "./page-source"
import type { PageRead } from "./page-source"
import { pageTitle } from "./page-title"
import { errorActions } from "./status"
import { currentNode, isPageBusy, NO_PAGE } from "./store"
import type { AccountState, PanelState, PanelStore, View, WaitReason } from "./store"
import type { Switches } from "./switches"
import { arriveAt, nodeAt, nodeURL, redirect } from "./trail"
import { trailStorage } from "./trail-storage"
import { isSection, PAGE } from "./tree-ids"

/** What the panel's controls can ask for. None of them throws or returns anything. */
export type PanelActions = {
  /**
   * Starts a sign-in. `reconsent` asks the user to approve plan usage again, for when the API
   * itself refused a call as not permitted; a sign-in without the permission always asks.
   */
  readonly signIn: (reconsent: boolean) => void
  readonly signOut: () => void
  /** Outlines the page in the target tab. */
  readonly outline: () => void
  /**
   * Stops the outline run under way, keeping what has arrived; or, while a click's outline waits
   * for the page's content, stops waiting and shows the page as it is.
   */
  readonly stop: () => void
  /** Tries again whatever last failed. */
  readonly retry: () => void
  /** Shows or hides the account and the settings. */
  readonly toggleSettings: () => void
  /** Opens one section's points, asking for them the first time, or closes them. */
  readonly toggle: (start: number) => void
  /**
   * Expands and loads any unloaded outline sections and points under `id` to cover the original
   * article (without running web searches), resolving true once ready to copy or false if aborted.
   */
  readonly prepareCopy: (id: string) => Promise<boolean>
  /** Scrolls the page to blocks `start`..`end`. */
  readonly scrollTo: (start: number, end: number) => void
  readonly saveSetting: (name: keyof SavedSettings, value: string | null) => void
  /**
   * Opens a page node that is not the current page: the tab goes there, and the click counts as
   * asking for its outline, which shows from the cache when there is one. Only a URL in the trail
   * is opened.
   */
  readonly openPage: (url: string) => void
  readonly retryCompact: (start: number) => void
  /**
   * Opens a point's or an explore bullet's explore bullets, asking the model (with web search)
   * the first time. The only thing that starts an explore request.
   */
  readonly explore: (path: ExplorePath) => void
  /** Closes a node's explore bullets, keeping them. */
  readonly collapse: (path: ExplorePath) => void
  /** Cancels the explore request in flight for `path`, keeping the bullets that arrived. */
  readonly stopExplore: (path: ExplorePath) => void
  /**
   * Collapses the page's own node to show the pages beside it, asking the model (with web search)
   * the first time only, when no related page results exist yet.
   */
  readonly zoomOut: () => void
  /** Retries a failed or stopped related-pages search. */
  readonly retryRelated: () => void
  /**
   * Cancels the search for the pages beside this one. It ends as an error of kind `cancelled`,
   * the pages found so far stay in the trail.
   */
  readonly stopRelated: () => void
  /** Expands the page's node again, keeping the pages found. */
  readonly zoomIn: () => void
  /** Shows the outline in the side panel or inside the page. */
  readonly setView: (view: View) => void
}

// A toolbar click the panel is acting on.
type Click = {
  /** When the toolbar was clicked, in epoch milliseconds. */
  readonly at: number
}

// How to prepare the page in the target tab.
/**
 * What asked for a page to be prepared, as `osz:run-start` reports it: a click on the toolbar, on
 * Outline, on a page node or on Retry, or nothing (a navigation, a tab switch).
 */
type Trigger = "toolbar" | "outline" | "open-page" | "retry" | "none"

type Preparation = {
  readonly trigger: Trigger
  /** Outline the page if it has no cached outline. */
  readonly run: boolean
  /** The toolbar click that asked for this, when one did. */
  readonly click: Click | null
  /**
   * Leave what is on screen alone until the page has been read again, and for good if it turns
   * out to be the same page. For reloads and for navigation within a page.
   */
  readonly quiet: boolean
}

/** A model list this fresh is not fetched again on the next cache miss. */
const MODEL_LIST_FRESH_MS = 60_000

/**
 * How long after a URL change within a document the page is read again. A single-page app
 * announces a new route before it has rendered it, so reading at once would read the old one.
 */
const SETTLE_MS = 500

/**
 * How long after the click a document can commit and still take the run it asked for. Redirect
 * hops happen within moments of the click; a navigation long after it is the user going somewhere
 * else. A document that committed in time keeps the run however long it then takes to load.
 */
const OWED_FRESH_MS = 15_000

/**
 * How long after its DOM is ready a document a click is owed to is read, if it has not finished
 * loading by then. One slow image or script can hold a page's load event for a minute, and the
 * reader who clicked would wait that long for the outline. Finishing the load reads it again.
 */
const LATE_LOAD_MS = 2000

/**
 * A run a click asked for that is owed to a document the tab has yet to load. It is bound to the
 * tab (it goes when the panel follows another tab) and to where the click was going, it is spent
 * once, and only a document that commits within `OWED_FRESH_MS` of the click can take it.
 */
type Owed = {
  readonly preparation: Preparation
  /** When the click was made. Never renewed. */
  readonly at: number
  /** The URL a page node's click is taking the tab to, until a document for it has committed. */
  readonly to: string | null
  /** Whether a document has committed for it. After that only a redirect hop carries it on. */
  readonly committed: boolean
}

/**
 * A document committing in the tab: where, how Chrome says it got there, and the node URL its
 * navigation set out for (null when it was not seen to start).
 */
type Commit = {
  readonly url: string
  readonly qualifiers: readonly string[]
  readonly from: string | null
}

/**
 * What an owed run becomes when a document commits. The first document is the one a click was
 * for: the opened page itself or a server redirect of the navigation to it, or for a toolbar click
 * whatever the tab loads next. Later documents get it only as a redirect that one makes. Anything
 * else, or a stale click, spends it. Another navigation that redirects is not the opened page's
 * redirect, so a server redirect counts only for the navigation that set out for `owed.to`.
 */
export const carryOwed = (owed: Owed, commit: Commit, now: number): Owed | null => {
  if (now - owed.at >= OWED_FRESH_MS) {
    return null
  }
  if (owed.to !== null) {
    const redirected = commit.qualifiers.includes("server_redirect") && commit.from === owed.to
    return nodeURL(commit.url) === owed.to || redirected
      ? { ...owed, committed: true, to: null }
      : null
  }
  if (!owed.committed) {
    return { ...owed, committed: true }
  }
  // A redirect the page makes says so, even when it then redirects on the server. A server
  // redirect alone is another navigation's.
  return commit.qualifiers.includes("client_redirect") ? owed : null
}

/**
 * How long after a click its outline waits for the page's content: a bot check to pass, or the
 * page to render its text. A check that passes by itself takes a few seconds; one a person has to
 * solve (notice it, tick the box, pick the pictures, sometimes twice) takes tens of seconds.
 * Ninety covers that with room, and is short enough that an outline nobody is waiting for any
 * more does not start minutes after the click.
 */
export const CONTENT_WAIT_MS = 90_000

/**
 * The longest a page with little text and no bot check is waited on before it is outlined as it
 * is. The page going quiet ends the wait sooner; this bounds a page that never does.
 */
const THIN_WAIT_MS = 10_000

/**
 * A click's outline waiting for the page's content. It lasts across the documents a bot check
 * loads at the page's own address, and ends when the content is there, `CONTENT_WAIT_MS` after
 * the click, on Stop, or when the tab goes anywhere else.
 */
type Waiting = {
  readonly preparation: Preparation
  /** When the click was made. Never renewed. */
  readonly at: number
  /** The waited page's origin and path, as `addressOf` gives them. */
  readonly page: string
  readonly reason: WaitReason
}

// The origin and path of a URL: the page itself, whatever tokens a bot check adds to and strips
// from its query while it runs.
const addressOf = (url: string): string => {
  const parsed = URL.canParse(url) ? new URL(url) : null
  return parsed === null ? url : `${parsed.origin}${parsed.pathname}`
}

const originOf = (url: string): string | null => (URL.canParse(url) ? new URL(url).origin : null)

/**
 * Whether a document committing in the tab carries on a click's wait for content: the waited page
 * again (a check reloading it, or posting its answer to it), a redirect the check page makes on
 * its own site, or the server redirecting a navigation that set out for the waited page. A link
 * or a typed address elsewhere, another site, or a commit after the deadline ends it.
 */
export const continuesWait = (
  wait: Pick<Waiting, "at" | "page">,
  commit: Commit,
  now: number
): boolean => {
  if (now - wait.at >= CONTENT_WAIT_MS) {
    return false
  }
  if (addressOf(commit.url) === wait.page) {
    return true
  }
  if (originOf(commit.url) !== originOf(wait.page)) {
    return false
  }
  const redirected =
    commit.qualifiers.includes("server_redirect") &&
    commit.from !== null &&
    addressOf(commit.from) === wait.page
  return redirected || commit.qualifiers.includes("client_redirect")
}

// The view a preparation keeps, and the content it keeps it for.
type KeptView = { readonly view: View; readonly fingerprint: string | null }

const viewAfterRead = (kept: KeptView, read: PageRead): View =>
  read.readable && read.extraction.fingerprint === kept.fingerprint ? kept.view : NO_PAGE.view

const NOTHING_ASKED = { click: null, run: false, trigger: "none" } as const

// The part of a URL that names the page, without what only names a state of it.
// The query is part of it: `?id=2` is another page that happens to share a path with `?id=1`.
const pathOf = (url: string): string => {
  const parsed = URL.canParse(url) ? new URL(url) : null
  return parsed === null ? url : `${parsed.origin}${parsed.pathname}${parsed.search}`
}

const accountOf = (status: SessionStatus): AccountState =>
  status.signedIn
    ? {
        accountId: status.identity.sub,
        canCallModels: status.canCallModels,
        label: status.identity.email ?? status.identity.name ?? "Signed in",
        state: "signed-in",
      }
    : { state: "signed-out" }

// Whether two account states are the same person: both signed in as one account, or neither
// signed in.
const sameSubject = (a: AccountState, b: AccountState): boolean =>
  a.state === "signed-in"
    ? b.state === "signed-in" && a.accountId === b.accountId
    : b.state !== "signed-in"

const sameAccount = (a: AccountState, b: AccountState): boolean =>
  a.state === b.state &&
  (a.state !== "signed-in" ||
    (b.state === "signed-in" &&
      a.accountId === b.accountId &&
      a.label === b.label &&
      a.canCallModels === b.canCallModels))

// Rejections here mean the tab or the worker went away mid-request. Whatever was being done no
// longer has a subject, and the tab listeners bring the panel to its next state.
const ignoreRejection = (): void => {
  // See `detach`.
}

const detach = <T>(work: Promise<T>): void => {
  void work.catch(ignoreRejection)
}

const setScrollSyncFor = async (tabId: number | null, enabled: boolean): Promise<void> => {
  if (tabId !== null) {
    await setScrollSync(tabId, enabled)
  }
}

const isLoading = async (tabId: number): Promise<boolean> => {
  try {
    const tab = await chrome.tabs.get(tabId)
    return tab.status === "loading"
  } catch {
    // No such tab; reading the page reports that.
    return false
  }
}

const activeTabOf = async (windowId: number): Promise<number | null> => {
  const [tab] = await chrome.tabs.query({ active: true, windowId })
  return tab?.id ?? null
}

// Forwards every event from `stream`, reporting the usage of any completed response.
const observeUsage = (stream: ModelStream, onUsage: (usage: TokenUsage) => void): ModelStream =>
  async function* observed(request, signal, onSent) {
    for await (const event of stream(request, signal, onSent)) {
      if (event.type === "done") {
        onUsage(event.usage)
      }
      yield event
    }
  }

const isSectionSettled = (state: PanelState, start: number): boolean => {
  const shown = state.outline.rows.get(start)
  if (shown === undefined) {
    return true
  }
  const status = state.compact.get(start)?.status
  if (status === "ready" || status === "error") {
    return true
  }
  return !shown.final && state.run.state !== "outlining"
}

/**
 * Starts the panel: loads what it needs, begins following its tab, and returns the actions for
 * its controls. Call once.
 */
export const startPanel = (store: PanelStore, switches: Switches): PanelActions => {
  const session = createExtensionSession()
  const readAccountId = async (): Promise<string | null> => {
    const status = await session.status()
    return status.signedIn ? status.identity.sub : null
  }
  const browserScheduler = createBrowserScheduler(window)
  const marks = createMarks(performance)
  const limiter = createLimiter(switches.concurrency, (peak) => {
    store.setState({ maxInFlight: peak })
  })
  const exploreSlots = createLimiter(MAX_CONCURRENT_EXPLORES, () => {
    // The shared limiter reports the peak of every kind of request.
  })
  const cache = switches.cache
    ? createPageCache(localArea, undefined, webLock, readAccountId)
    : null
  const settingsRecord = savedSettingsRecord(localArea)
  const modelsRecord = modelListRecord(localArea)
  const usageRec = usageRecord(localArea)
  const plan =
    switches.windows === null
      ? DEFAULT_WINDOW_PLAN
      : { ...DEFAULT_WINDOW_PLAN, maxWindows: switches.windows }

  let pageSession: PageSession | null = null
  // Reading the page and opening a session both wait on the browser, and either can be overtaken
  // while it waits. Each takes a new number when it starts and stops if it resumes to find a
  // later one. They count separately because reading the page again and finding it unchanged
  // must leave the session that is being opened for it alone.
  let preparations = 0
  let generation = 0
  // The preparation that is waiting to read the page, if any.
  let inFlight: Preparation | null = null
  // A run the user asked for that has not started yet, because they are signed out.
  let wantsRun = false
  let afterSignIn: {
    readonly tabId: number
    readonly url: string
    readonly fingerprint: string
  } | null = null
  // What was asked for while the page was still loading, or a moment before it was replaced. It
  // is owed again to the page that finishes loading, with the click that asked for it, so a
  // redirect hop or a page read half-loaded does not lose the click's run.
  let owed: Owed | null = null
  // The click the page on screen was read for, until a run starts for it. A page that redirects
  // on its own once loaded (a meta refresh, a script) and had nothing to outline passes the click
  // on, as a redirect hop would; once a run has gone out for it, it does not.
  let readFor: Owed | null = null
  // The node URL the tab's latest navigation set out for.
  let navigatingTo: string | null = null
  let lateRead: ReturnType<typeof setTimeout> | undefined
  // A click's outline waiting for the page's content, and the timer that ends the wait.
  let waiting: Waiting | null = null
  let waitDeadline: ReturnType<typeof setTimeout> | undefined
  // The address whose wait ended without its content (its time ran out, or the reader stopped
  // it). Asking again there outlines the page as it is: whatever was waited for did not come, and
  // a short page with a captcha form on it would otherwise never be outlined.
  let waitedOut: string | null = null
  // An outline was started for the page on screen, so trying again means outlining again.
  let outlineStarted = false
  // The page on screen was prepared for a toolbar click.
  let fromClick = false
  // Makes the cache entry for the page on screen under another URL, while a session is open.
  let entryFor: ((url: string) => PageCacheEntry | null) | null = null
  let settling: ReturnType<typeof setTimeout> | undefined
  // The sections and explored nodes each page was left with open, by model, content and URL, for
  // as long as this panel is open; and the key of the page on screen, while it has a session.
  const leftAt = new Map<string, Pick<PanelState, "expanded" | "exploring">>()
  let levelKey: string | null = null
  // The path the page on screen had when its session was opened. The URL in the store follows
  // the tab's; this stays, to tell a page that is still filling in from a route change.
  let sessionPath = ""
  let modelsFetchedAt = 0
  let listing: Promise<ChatGPTError | null> | null = null
  let modelRequests = new AbortController()
  let accountChecks = 0
  let signingOut = false
  let handledClickAt = 0
  let windowId: number | null = null
  const trails = trailStorage(sessionArea, webLock, readAccountId)
  // The pages found beside a page whose session has ended, for the next session of that page.
  let foundBeside: { readonly key: string; readonly pages: readonly RelatedPage[] } | null = null
  // The tab whose saved trail is in the store. Until it has been read, nothing is saved over it.
  let trailOf: number | null = null

  const settings = (): ResolvedSettings | null => {
    const { models, saved } = store.getState()
    return resolveSettings(models, saved)
  }

  const endSession = (): void => {
    // Pages found beside the page on screen outlive its session, for the next one of that page.
    const found = pageSession?.relatedFound() ?? null
    const { page } = store.getState()
    if (found !== null && page.state === "extracted") {
      foundBeside = { key: `${page.fingerprint} ${pageURL(page.url)}`, pages: found }
    }
    pageSession?.end()
    pageSession = null
    entryFor = null
    levelKey = null
  }

  // Opens again the sections and explored nodes the reader left open on a cached page, each only
  // when what it shows came out of the cache with the outline. The rest stay closed, as every
  // node of a newly shown page is, so that no request is ever made without a click on the page
  // it is for.
  const restoreExpanded = (key: string): void => {
    const { compact, explore } = store.getState()
    const left = leftAt.get(key)
    const expanded = [...(left?.expanded ?? [])].filter(
      (start) => compact.get(start)?.status === "ready"
    )
    const exploring = [...(left?.exploring ?? [])].filter(
      (path) => explore.get(path)?.status === "ready"
    )
    store.setState({ expanded: new Set(expanded), exploring: new Set(exploring) })
  }

  const remember = (): void => {
    if (levelKey !== null) {
      const { expanded, exploring } = store.getState()
      leftAt.set(levelKey, { expanded, exploring })
    }
  }

  const setExpanded = (expanded: ReadonlySet<number>): void => {
    store.setState({ expanded })
    remember()
    pageSession?.syncCompact()
  }

  const setExploring = (exploring: ReadonlySet<ExplorePath>): void => {
    store.setState({ exploring })
    remember()
  }

  const applyModels = (models: readonly Model[]): void => {
    const previous = settings()?.model.slug
    store.setState({ models })
    if (pageSession !== null && previous !== settings()?.model.slug) {
      detach(openSession())
    }
  }

  const refreshModels = (): Promise<ChatGPTError | null> => {
    const { account } = store.getState()
    if (account.state !== "signed-in" || signingOut) {
      return Promise.resolve(failure("signed-out"))
    }
    if (!account.canCallModels) {
      return Promise.resolve(failure("not-permitted"))
    }
    if (listing !== null) {
      return listing
    }
    modelsFetchedAt = Date.now()
    const { signal } = modelRequests
    const modelSDK = createSDK({
      fetch: (input, init) =>
        extensionFetch(input, {
          ...init,
          signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        }),
      session,
    })
    listing = refreshModelList(modelSDK, modelsRecord, Date.now, account.accountId, signal, {
      lock: webLock,
      readAccountId,
    })
      .then((listed) => {
        if (!listed.ok) {
          return listed.error
        }
        if (!signal.aborted) {
          applyModels(listed.value)
        }
        return null
      })
      .finally(() => {
        if (!signal.aborted) {
          listing = null
        }
      })
    return listing
  }

  const ensureModels = (): Promise<ChatGPTError | null> =>
    store.getState().models.length > 0 ? Promise.resolve(null) : refreshModels()

  const cancelListing = (): void => {
    modelRequests.abort()
    modelRequests = new AbortController()
    listing = null
    modelsFetchedAt = 0
  }

  // A page with no cached outline is about to be outlined or offered for it, which is when a
  // stale model list would matter. So this is when the list is brought up to date.
  const refreshStaleModels = (): void => {
    if (Date.now() - modelsFetchedAt > MODEL_LIST_FRESH_MS) {
      detach(refreshModels())
    }
  }

  const syncScroll = (): void => {
    const { page, tabId } = store.getState()
    if (page.state === "extracted") {
      detach(setScrollSyncFor(tabId, document.visibilityState === "visible"))
    }
  }

  // Starts the outline work for the extracted page under the current model: shows the cached
  // outline, or runs a new one when asked to. `fresh` looks past the cached outline, which is
  // only replaced once the new run has finished.
  // Pages a session of this same page found before this one, kept so they are not searched for
  // again. Taken once.
  const takeFoundBeside = (page: { readonly fingerprint: string; readonly url: string }) => {
    const pages =
      foundBeside?.key === `${page.fingerprint} ${pageURL(page.url)}` ? foundBeside.pages : []
    foundBeside = null
    return pages
  }

  const openSession = async (): Promise<void> => {
    endSession()
    generation += 1
    outlineStarted = false
    const mine = generation
    store.setState({
      cache: null,
      compact: new Map(),
      expanded: NO_PAGE.expanded,
      explore: NO_PAGE.explore,
      exploring: NO_PAGE.exploring,
      outline: NO_PAGE.outline,
      pageCollapsed: NO_PAGE.pageCollapsed,
      related: NO_PAGE.related,
      run: { state: "none" },
    })
    const { account, page } = store.getState()
    if (page.state !== "extracted" || account.state !== "signed-in" || signingOut) {
      return
    }
    sessionPath = pathOf(page.url)
    // Without a model list nothing can run, so failing to get one is the panel's state. A list
    // with no models in it means the account has none to offer.
    const [unlisted, promptVersion] = await Promise.all([ensureModels(), PROMPT_VERSION])
    const resolved = settings()
    if (mine !== generation) {
      return
    }
    if (resolved === null) {
      store.setState({ run: { error: unlisted ?? failure("not-eligible"), state: "error" } })
      return
    }
    const model = resolved.model.slug
    const entryAt = (url: string): PageCacheEntry | null =>
      cache?.entry({
        accountId: account.accountId,
        fingerprint: page.fingerprint,
        model,
        promptVersion: `${promptVersion}/${plan.maxWindows}`,
        url,
      }) ?? null
    const entry = entryAt(page.url)
    const created = createPageSession({
      blocks: page.blocks,
      cache: entry,
      exploreSlots,
      idleMs: STREAM_IDLE_MS,
      images: {
        deadlineMs: IMAGE_DEADLINE_MS,
        decode: decodeImage,
        fetchImage: (src, signal) => fetchImage(src, signal, page.url),
        fromPage: async (index) => {
          const { tabId } = store.getState()
          const image = tabId === null ? null : await requestImage(tabId, index, page.fingerprint)
          return image?.ok === true ? image.dataURL : null
        },
      },
      limiter,
      pageTitle: page.title,
      pageURL: pageURL(page.url),
      marks,
      now: () => performance.now(),
      plan,
      scheduler: browserScheduler,
      // The effort and the speed are read when each request starts, so changing them applies to
      // the next request without starting the page over.
      stream: observeUsage(
        (request, signal, onSent) => {
          const current = settings()
          const choice = {
            effort: current?.model.slug === model ? current.effort : null,
            model,
            serviceTier: current?.model.slug === model ? current.tier : null,
          }
          return createSDKStream({ fetch: extensionFetch, session }, choice)(
            request,
            signal,
            onSent
          )
        },
        (usage) => {
          detach(recordUsage(usageRec, account.accountId, usage, { lock: webLock, readAccountId }))
        }
      ),
      store,
      streaming: switches.stream,
    })
    pageSession = created
    entryFor = entryAt
    const cached = (await entry?.read()) ?? null
    if (mine !== generation) {
      return
    }
    if (
      account.canCallModels &&
      afterSignIn !== null &&
      afterSignIn.tabId === store.getState().tabId &&
      afterSignIn.url === pageURL(page.url) &&
      afterSignIn.fingerprint === page.fingerprint
    ) {
      wantsRun = true
      afterSignIn = null
    }
    levelKey = `${model} ${page.fingerprint} ${pageURL(page.url)}`
    const beside = takeFoundBeside(page)
    if (cached !== null) {
      wantsRun = false
      marks.mark("osz:cache-hit")
      store.setState({ cache: "hit" })
      created.showCached(cached)
      created.adoptRelated(beside)
      restoreExpanded(levelKey)
      return
    }
    created.adoptRelated(beside)
    marks.mark("osz:cache-miss")
    store.setState({ cache: "miss" })
    refreshStaleModels()
    if (wantsRun && account.canCallModels) {
      wantsRun = false
      readFor = null
      outlineStarted = true
      await created.outline()
    }
  }

  // A newer credential notification can overtake an earlier storage read.
  const recheckAccount = async (): Promise<void> => {
    accountChecks += 1
    const check = accountChecks
    await ready
    const account = accountOf(await session.status())
    if (check === accountChecks && !signingOut) {
      applyAccount(account)
    }
  }

  const load = async (): Promise<void> => {
    try {
      const [status, saved, modelList, signIn, storedUsage] = await Promise.all([
        session.status(),
        settingsRecord.read(),
        modelsRecord.read(),
        signInStatusRecord.read(),
        usageRec.read(),
      ])
      const cached =
        status.signedIn && modelList?.accountId === status.identity.sub ? modelList : null
      const usage =
        status.signedIn && storedUsage?.accountId === status.identity.sub
          ? tokensOf(storedUsage)
          : NO_USAGE
      modelsFetchedAt = cached?.fetchedAt ?? 0
      store.setState({
        account: accountOf(status),
        models: cached?.models ?? [],
        saved: saved ?? store.getState().saved,
        signIn: signIn ?? { phase: "idle" },
        usage,
      })
      if (status.signedIn && status.canCallModels) {
        // The pickers need a list whatever page the panel is on.
        detach(ensureModels())
      }
    } catch {
      // Storage could not be read, so there are no credentials to act with.
      store.setState({ account: { state: "signed-out" } })
    }
  }

  // Everything that depends on the account or the settings waits for this once.
  const ready = load()

  const forgetWait = (): void => {
    clearTimeout(waitDeadline)
    waiting = null
  }

  // Forgets the click a run was owed to, as leaving the tab or the account does.
  const forgetClick = (): void => {
    owed = null
    readFor = null
    forgetWait()
  }

  const cancelSettle = (): void => {
    clearTimeout(settling)
    settling = undefined
  }

  // The tab is at `url` now: its node becomes current, and a page not in the trail gets one, right
  // after the page the reader came from. `title` and `description` are the page's own, once it has
  // been read.
  const arrive = (url: string, title: string | null, description = ""): void => {
    const target = nodeURL(url)
    const { currentURL, trail } = store.getState()
    if (target === null) {
      store.setState({ currentURL: null })
      return
    }
    store.setState({
      currentURL: target,
      trail: arriveAt(trail, currentURL, target, title, description),
    })
  }

  // Shows the tab's saved trail, with the page it is on now in it. The trail belongs to the
  // account, so it waits for the account to be known; read before that, it would be no one's,
  // and nothing the tab does would be saved.
  const loadTrail = async (tabId: number): Promise<void> => {
    await ready
    const { account } = store.getState()
    const accountId = account.state === "signed-in" ? account.accountId : null
    const saved = accountId === null ? [] : await trails.read(accountId, tabId).catch(() => [])
    const now = store.getState()
    if (now.tabId !== tabId || !sameSubject(now.account, account)) {
      return
    }
    trailOf = accountId === null ? null : tabId
    store.setState((state) => ({
      trail:
        // The page may have been read before the saved trail came, so its node keeps what it
        // learned then.
        state.currentURL === null
          ? saved
          : arriveAt(
              saved,
              null,
              state.currentURL,
              currentNode(state)?.title ?? null,
              currentNode(state)?.gist ?? ""
            ),
    }))
  }

  store.subscribe((state, before) => {
    const { account, tabId, trail } = state
    const changed = trail !== before.trail && tabId !== null && tabId === trailOf
    if (changed && account.state === "signed-in") {
      detach(trails.write(account.accountId, tabId, trail))
    }
  })

  const resetPage = (view: View = NO_PAGE.view): void => {
    cancelSettle()
    endSession()
    generation += 1
    store.setState({ ...NO_PAGE, view })
  }

  // True when what was read is the content already on screen: a reload, a jump within the page,
  // or a site rewriting its own URL. What is on screen then still holds and whatever is running
  // carries on. Reading the page again reinstalled the content script if it was gone. Only the
  // URL may be new, and then the outline is cached under that one too.
  const keepsPage = (extraction: ExtractResponse): boolean => {
    const shown = store.getState().page
    if (shown.state !== "extracted" || shown.fingerprint !== extraction.fingerprint) {
      return false
    }
    if (pageURL(extraction.url) !== pageURL(shown.url)) {
      arrive(extraction.url, pageTitle(extraction.title), extraction.description)
      store.setState({ page: { ...shown, url: extraction.url } })
      pageSession?.rekey(entryFor?.(extraction.url) ?? null, {
        title: extraction.title,
        url: pageURL(extraction.url),
      })
    }
    syncScroll()
    return true
  }

  // Reading the page on screen again (regenerate, retry, outline) keeps where it is shown, unless
  // the read finds other content. A navigation or a tab switch has already put it back in the
  // side panel by then.
  const viewKept = (): KeptView => {
    const { page, view } = store.getState()
    return { fingerprint: page.state === "extracted" ? page.fingerprint : null, view }
  }

  // The wait for a click's content ended without it: its time ran out, or the reader stopped it.
  // The page is shown as it is, and nothing is outlined until asked for again.
  const endWait = (): void => {
    if (waiting === null) {
      return
    }
    waitedOut = waiting.page
    forgetClick()
    wantsRun = false
    detach(prepare({ ...NOTHING_ASKED, quiet: false }))
  }

  // For a run a click asked for: the page as read once its content is there, waiting for it as
  // long as the click allows. A read that is unreadable, ready, or of a page already waited out is
  // used as it is, and so is a thin one the page has finished rendering. Null when this
  // preparation was overtaken, the page went away mid-wait (its next document carries the wait
  // on), or the wait ran out.
  // Whether the outline of `extraction` is cached for the account and model the panel would use.
  const isCached = async (extraction: ExtractResponse): Promise<boolean> => {
    const { account } = store.getState()
    const resolved = settings()
    if (cache === null || account.state !== "signed-in" || resolved === null) {
      return false
    }
    const entry = cache.entry({
      accountId: account.accountId,
      fingerprint: extraction.fingerprint,
      model: resolved.model.slug,
      promptVersion: `${await PROMPT_VERSION}/${plan.maxWindows}`,
      url: extraction.url,
    })
    // Storage that cannot be read holds no outline to show.
    return (await entry.read().catch(() => null)) !== null
  }

  // Whether a read is as good as the page gets: its content is there, the reader already waited
  // this address out, or a thin page has finished rendering.
  const isSettled = ({ readiness, url }: ExtractResponse, waited: boolean): boolean =>
    readiness === "ready" || addressOf(url) === waitedOut || (waited && readiness === "thin")

  const awaitContent = async (
    tabId: number,
    read: PageRead,
    preparation: Preparation,
    mine: number,
    waited = false
  ): Promise<PageRead | null> => {
    if (!read.readable || isSettled(read.extraction, waited)) {
      forgetWait()
      return read
    }
    const { readiness, url } = read.extraction
    const page = addressOf(url)
    // Only a read that would spend a request waits. A cached outline shows at once, as a cached
    // revisit must (in well under 150 ms); a shell that matched the cache is a cache miss later.
    if (!waited && (await isCached(read.extraction))) {
      return mine === preparations ? read : null
    }
    const at = waiting?.at ?? preparation.click?.at ?? Date.now()
    const left = at + CONTENT_WAIT_MS - Date.now()
    if (left <= 0) {
      // A page that took the whole wait to load at all is read as it is.
      if (waiting === null) {
        return read
      }
      endWait()
      return null
    }
    if (waiting === null) {
      waitDeadline = setTimeout(endWait, left)
    }
    const reason = readiness === "challenge" ? "check" : "loading"
    waiting = { at, page, preparation, reason }
    resetPage()
    store.setState({ page: { reason, state: "waiting" } })
    const next = await awaitPage(tabId, reason === "check" ? left : Math.min(left, THIN_WAIT_MS))
    // Whatever ended the wait meanwhile (leaving the tab, signing out) took the click with it.
    if (mine !== preparations || next === null || waiting === null) {
      return null
    }
    return awaitContent(tabId, { extraction: next, readable: true }, preparation, mine, true)
  }

  // What a preparation acts on. A click waiting for content owns every read of the page until it
  // has it. Otherwise the page finishing its load can overtake the preparation a click started,
  // and what the click asked for carries over to the page as loaded.
  const preparationFor = (asked: Preparation): Preparation => {
    if (waiting !== null) {
      return { ...waiting.preparation, quiet: true }
    }
    return asked.quiet && inFlight !== null
      ? { ...inFlight, run: asked.run || inFlight.run }
      : asked
  }

  const prepare = async (asked: Preparation): Promise<void> => {
    const { tabId } = store.getState()
    preparations += 1
    const mine = preparations
    const startedAt = performance.now()
    if (!asked.quiet) {
      // Something was asked for again: an earlier click's wait for content is over.
      forgetWait()
    }
    const preparation = preparationFor(asked)
    inFlight = preparation
    const kept = viewKept()
    if (!preparation.quiet) {
      resetPage(kept.view)
    }
    if (tabId === null) {
      inFlight = null
      store.setState({ page: { state: "restricted" } })
      return
    }
    const [first, loading] = await Promise.all([readPage(tabId), isLoading(tabId), ready])
    if (mine !== preparations) {
      return
    }
    inFlight = null
    if (preparation.quiet && first.readable && keepsPage(first.extraction)) {
      return
    }
    const read = preparation.run ? await awaitContent(tabId, first, preparation, mine) : first
    if (read === null) {
      return
    }
    resetPage(viewAfterRead(kept, read))
    wantsRun = preparation.run
    fromClick = preparation.click !== null
    marks.clear()
    const { trigger } = preparation
    marks.mark(
      "osz:run-start",
      preparation.click === null ? { trigger } : { clickedAt: preparation.click.at, trigger },
      startedAt
    )
    if (!read.readable) {
      store.setState({ page: { state: "restricted" } })
      return
    }
    const { blocks, description, durationMs, fingerprint, title, url } = read.extraction
    marks.mark("osz:extracted", { blocks: blocks.length, durationMs })
    if (blocks.length === 0) {
      const restricted = await showsPDF(tabId)
      if (mine === preparations) {
        store.setState({ page: { state: restricted ? "restricted" : "empty" } })
      }
      return
    }
    owed =
      preparation.run && loading
        ? { at: preparation.click?.at ?? Date.now(), committed: true, preparation, to: null }
        : null
    arrive(url, pageTitle(title), description)
    store.setState({ page: { blocks, fingerprint, state: "extracted", title, url } })
    syncScroll()
    await openSession()
  }

  const actOnClick = async (record: ClickRecord | null): Promise<Click | null> => {
    const fresh =
      record !== null &&
      record.tabId === store.getState().tabId &&
      record.at > handledClickAt &&
      Date.now() - record.at < CLICK_FRESH_MS
    if (windowId === null || !fresh) {
      return null
    }
    handledClickAt = record.at
    // Taken, so that reloading the panel does not act on the same click again.
    if (
      !(await clickRecord(windowId, sessionArea).consume(record)) ||
      store.getState().tabId !== record.tabId ||
      handledClickAt !== record.at
    ) {
      return null
    }
    return { at: record.at }
  }

  const setTarget = (tabId: number | null): void => {
    const previous = store.getState().tabId
    if (tabId === previous) {
      return
    }
    wantsRun = false
    forgetClick()
    clearTimeout(lateRead)
    detach(setScrollSyncFor(previous, false))
    trailOf = null
    store.setState({ currentURL: null, tabId, trail: [], view: NO_PAGE.view })
    if (tabId !== null) {
      detach(loadTrail(tabId))
    }
    detach(prepare({ ...NOTHING_ASKED, quiet: false }))
  }

  const loadAccountUsage = async (accountId: string): Promise<void> => {
    const stored = await usageRec.read()
    const current = store.getState().account
    if (
      stored?.accountId === accountId &&
      !signingOut &&
      current.state === "signed-in" &&
      current.accountId === accountId
    ) {
      store.setState({ usage: tokensOf(stored) })
    }
  }

  const applyUsageChange = (
    change: chrome.storage.StorageChange | undefined,
    account: AccountState
  ): void => {
    if (change === undefined) {
      return
    }
    if (change.newValue === undefined) {
      store.setState({ usage: NO_USAGE })
      return
    }
    const parsedUsage = usageRec.parse(String(change.newValue))
    if (
      parsedUsage !== null &&
      !signingOut &&
      account.state === "signed-in" &&
      parsedUsage.accountId === account.accountId
    ) {
      store.setState({ usage: tokensOf(parsedUsage) })
    }
  }

  const applyAccount = (account: AccountState): void => {
    const before = store.getState().account
    if (sameAccount(before, account)) {
      return
    }
    if (account.state === "signed-out") {
      // A read under way, or a wait for content, would otherwise finish into a run for the click
      // the account took with it.
      const reading = inFlight !== null || waiting !== null
      wantsRun = false
      afterSignIn = null
      forgetClick()
      if (reading) {
        detach(prepare({ ...NOTHING_ASKED, quiet: false }))
      }
    }
    cancelListing()
    if (!sameSubject(before, account)) {
      // Where the reader has been belongs to the account they were signed in as: another account,
      // or none, starts from the page on screen and its own saved trail.
      const { currentURL, tabId } = store.getState()
      const node = currentNode(store.getState())
      trailOf = null
      foundBeside = null
      store.setState({
        account,
        models: [],
        trail: currentURL === null ? [] : arriveAt([], null, currentURL, node?.title ?? null),
        usage: NO_USAGE,
      })
      if (account.state === "signed-in") {
        detach(loadAccountUsage(account.accountId))
      }
      if (tabId !== null) {
        detach(loadTrail(tabId))
      }
    }
    store.setState({ account, models: [] })
    if (account.state === "signed-in" && account.canCallModels) {
      detach(ensureModels())
    }
    // Signing in picks up where the page was left, including a run that was waiting for it;
    // signing out stops everything in flight and clears what the account produced.
    detach(openSession())
  }

  const follow = async (): Promise<void> => {
    const current = await chrome.windows.getCurrent()
    windowId = current.id ?? null
    const beforeQuery = preparations
    const tabId = switches.tabId ?? (windowId === null ? null : await activeTabOf(windowId))
    if (beforeQuery === preparations) {
      store.setState({ tabId })
      if (tabId !== null) {
        await loadTrail(tabId)
      }
    }
    // Read after binding the target. A click arriving while Chrome looked up the active tab
    // was persisted by the worker but could not yet match our storage listener.
    const beforeRead = preparations
    const click = await actOnClick(
      windowId === null ? null : await clickRecord(windowId, sessionArea).read()
    )
    if (click === null && (beforeRead !== preparations || beforeQuery !== beforeRead)) {
      return
    }
    await prepare({
      click,
      quiet: false,
      run: click !== null,
      trigger: click === null ? "none" : "toolbar",
    })
  }

  chrome.tabs.onActivated.addListener((active) => {
    if (switches.tabId === null && active.windowId === windowId) {
      setTarget(active.tabId)
    }
  })

  // Reads the page again a moment after its URL changed without a new document, and lets the
  // content decide what that was. Unchanged content keeps the outline and anything running.
  // Changed content is another page; a run carries over to it only when the path is the same,
  // which is a page that was still filling in, not a route the reader moved to.
  const settle = async (): Promise<void> => {
    settling = undefined
    const { page, run, tabId } = store.getState()
    if (tabId === null || inFlight !== null || owed !== null) {
      // A read is under way or due when the page finishes loading, and it will see the same.
      return
    }
    const tab = await chrome.tabs.get(tabId)
    if (waiting !== null) {
      // A bot check adds tokens to its address and strips them again; what it renders is the
      // content script's to watch. Another route is the reader moving on, and ends the wait.
      if (addressOf(tab.url ?? "") === waiting.page) {
        return
      }
      forgetWait()
    }
    const carried =
      page.state === "extracted" &&
      sessionPath === pathOf(tab.url ?? "") &&
      (wantsRun || run.state === "outlining")
    await prepare({ ...NOTHING_ASKED, quiet: true, run: carried })
  }

  // What the tab's next document is owed when the current one is replaced. A run that was asked
  // for but had not got as far as a loaded page (the click's first read, a redirect hop) goes
  // with the tab, click and all. So does a run on a page that is only being reloaded. A run on a
  // loaded page the reader then leaves does not.
  const owedToNewDocument = (commit: Commit): Owed | null => {
    const { page, run } = store.getState()
    // A click waiting for content goes only where its wait goes, however long it has waited.
    if (waiting !== null) {
      if (!continuesWait(waiting, commit, Date.now())) {
        forgetWait()
        return null
      }
      const { at, preparation } = waiting
      return { at, committed: true, preparation, to: null }
    }
    if (inFlight?.run === true) {
      const at = inFlight.click?.at ?? Date.now()
      return { at, committed: true, preparation: inFlight, to: null }
    }
    const pending = owed ?? readFor
    const carried = pending === null ? null : carryOwed(pending, commit, Date.now())
    if (carried !== null) {
      return carried
    }
    const shownURL = page.state === "extracted" ? pageURL(page.url) : null
    const reloading = pageURL(commit.url) === shownURL
    return reloading && (wantsRun || run.state === "outlining")
      ? {
          at: Date.now(),
          committed: true,
          preparation: { ...NOTHING_ASKED, quiet: true, run: true },
          to: null,
        }
      : null
  }

  // `chrome.tabs.onUpdated` reports `history.pushState` exactly as it reports a navigation, as a
  // load that starts and completes, so it cannot say whether the tab has a new document.
  // `chrome.webNavigation` can: a document being replaced is a commit, and a URL changing inside
  // a document is a history or fragment update.
  const isTargetFrame = (details: { readonly frameId: number; readonly tabId: number }): boolean =>
    details.frameId === 0 && details.tabId === store.getState().tabId

  chrome.webNavigation.onCommitted.addListener((details) => {
    if (!isTargetFrame(details)) {
      return
    }
    // A new document. What is on screen is about the old one, so it goes now, and the new one is
    // read once it has loaded.
    const commit: Commit = {
      from: navigatingTo,
      qualifiers: details.transitionQualifiers,
      url: details.url,
    }
    const opened = owed?.to ?? null
    owed = owedToNewDocument(commit)
    readFor = null
    navigatingTo = null
    clearTimeout(lateRead)
    preparations += 1
    inFlight = null
    wantsRun = false
    resetPage()
    if (waiting !== null) {
      store.setState({ page: { reason: waiting.reason, state: "waiting" } })
    }
    if (waitedOut !== addressOf(details.url)) {
      waitedOut = null
    }
    // The opened page's server redirect: its node moves to where the page really is.
    const landed = nodeURL(details.url)
    if (opened !== null && owed !== null && landed !== null && landed !== opened) {
      store.setState((state) => ({ trail: redirect(state.trail, opened, landed) }))
    }
    arrive(details.url, null)
  })

  chrome.webNavigation.onBeforeNavigate.addListener((details) => {
    if (isTargetFrame(details)) {
      navigatingTo = nodeURL(details.url)
    }
  })

  // The URL changed inside the same document. Nothing is known yet about the content, so nothing
  // on screen changes yet.
  const settleSoon = (details: { readonly frameId: number; readonly tabId: number }): void => {
    if (isTargetFrame(details)) {
      clearTimeout(settling)
      settling = setTimeout(() => detach(settle()), SETTLE_MS)
    }
  }
  chrome.webNavigation.onHistoryStateUpdated.addListener(settleSoon)
  chrome.webNavigation.onReferenceFragmentUpdated.addListener(settleSoon)

  // Reads the tab's document once it has loaded, or once it has kept a click waiting too long.
  // Also how a document change that was not seen as a commit is caught: the read finds other
  // content and the page starts over.
  // A click is spent here on the document it was for, once. A document read for the first time
  // takes it however slowly it loaded: it took the click by committing in time, and any other
  // document would have committed since. A document read again, after a run was started on it
  // half-loaded, takes it only while it is fresh. The page being left can finish loading before
  // the opened one commits; that spends nothing.
  const readLoaded = (): void => {
    clearTimeout(lateRead)
    if (owed?.to !== null && owed !== null) {
      detach(prepare({ ...NOTHING_ASKED, quiet: true, run: wantsRun }))
      return
    }
    const unread = store.getState().page.state !== "extracted"
    const taken = owed !== null && (unread || Date.now() - owed.at < OWED_FRESH_MS) ? owed : null
    const asked = taken?.preparation ?? NOTHING_ASKED
    readFor = unread ? taken : null
    owed = null
    detach(prepare({ ...asked, quiet: true, run: wantsRun || asked.run }))
  }

  // Only a document a click is waiting on is read before it has loaded.
  const clickWaits = (): boolean =>
    owed !== null &&
    owed.to === null &&
    inFlight === null &&
    store.getState().page.state !== "extracted"

  chrome.webNavigation.onDOMContentLoaded.addListener((details) => {
    if (isTargetFrame(details) && clickWaits()) {
      clearTimeout(lateRead)
      lateRead = setTimeout(() => {
        if (clickWaits()) {
          readLoaded()
        }
      }, LATE_LOAD_MS)
    }
  })

  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (tabId !== store.getState().tabId) {
      return
    }
    if (change.discarded) {
      clearTimeout(lateRead)
      forgetClick()
      preparations += 1
      inFlight = null
      wantsRun = false
      resetPage()
      store.setState({ page: { reason: "discarded", state: "restricted" } })
    } else if (change.status === "complete") {
      readLoaded()
    }
  })

  chrome.tabs.onRemoved.addListener((tabId) => {
    if (tabId === store.getState().tabId) {
      setTarget(null)
      store.setState({ page: { reason: "closed", state: "restricted" } })
    }
  })

  chrome.storage.session.onChanged.addListener((changes) => {
    const status = changes[signInStatusRecord.key]
    if (status !== undefined) {
      const parsed = signInStatusRecord.parse(String(status.newValue ?? ""))
      store.setState({ signIn: parsed ?? { phase: "idle" } })
    }
    if (windowId === null) {
      return
    }
    const record = clickRecord(windowId, sessionArea)
    const clicked = changes[record.key]
    if (clicked?.newValue !== undefined) {
      detach(
        (async () => {
          const click = await actOnClick(record.parse(String(clicked.newValue)))
          if (click !== null) {
            await prepare({ click, quiet: false, run: true, trigger: "toolbar" })
          }
        })()
      )
    }
  })

  chrome.storage.local.onChanged.addListener((changes) => {
    const changed = changes[settingsRecord.key]
    if (changed !== undefined) {
      const saved = settingsRecord.parse(String(changed.newValue ?? ""))
      if (saved !== null) {
        const previous = settings()?.model.slug
        store.setState({ saved, settingsSaveFailed: false })
        if (previous !== settings()?.model.slug) {
          detach(openSession())
        }
      }
    }
    const models = changes[modelsRecord.key]
    const parsed = models === undefined ? null : modelsRecord.parse(String(models.newValue ?? ""))
    const { account } = store.getState()
    if (
      parsed !== null &&
      !signingOut &&
      account.state === "signed-in" &&
      parsed.accountId === account.accountId
    ) {
      modelsFetchedAt = parsed.fetchedAt
      applyModels(parsed.models)
    }
    applyUsageChange(changes[usageRec.key], account)
    const credentials = changes["chatgpt.credentials"]
    if (credentials !== undefined) {
      if (credentials.newValue === undefined) {
        // The sign-out has happened as far as this panel is concerned. The worker goes on to
        // revoke the token, which can take over a minute, and nothing here waits for that.
        signingOut = false
        accountChecks += 1
        applyAccount({ state: "signed-out" })
      } else if (store.getState().signIn.phase === "pending") {
        // Credentials arriving while a sign-in is pending are that sign-in completing; the worker
        // saves them before it reports the attempt over.
        detach(resumeAfterSignIn())
      } else {
        detach(recheckAccount())
      }
    }
  })

  onContentEvent((event, tabId) => {
    // Inline view's intents are the inline bridge's to handle.
    if (event.type !== "content/viewport-block") {
      return
    }
    const { activeBlock, page, tabId: target } = store.getState()
    const current = page.state === "extracted" && page.fingerprint === event.fingerprint
    if (tabId === target && current && activeBlock !== event.index) {
      store.setState({ activeBlock: event.index })
    }
  })

  // Scroll sync is only worth its scroll listener while someone can see the panel.
  document.addEventListener("visibilitychange", syncScroll)
  window.addEventListener("pagehide", () => {
    preparations += 1
    generation += 1
    cancelSettle()
    endSession()
    cancelListing()
    detach(setScrollSyncFor(store.getState().tabId, false))
  })

  // An error is for the reader to deal with first, so it does not arrive beneath open settings.
  store.subscribe((state, before) => {
    if (state.run.state === "error" && before.run.state !== "error" && state.settingsOpen) {
      store.setState({ settingsOpen: false })
    }
  })

  void follow().catch(() => {
    if (preparations === 0) {
      store.setState({ page: { state: "restricted" } })
    }
  })

  const scrollTo = async (start: number, end: number): Promise<void> => {
    const { page, tabId } = store.getState()
    if (page.state !== "extracted" || tabId === null) {
      return
    }
    const attempt = async (): Promise<boolean> => {
      try {
        const reply = await requestScrollTo(tabId, start, end, page.fingerprint)
        return reply.ok || reply.reason === "out-of-range"
      } catch {
        // The content script is gone: the page was reloaded or replaced.
        return false
      }
    }
    const current = generation
    if ((await attempt()) || generation !== current) {
      return
    }
    // The page changed under the outline, or lost its content script. Reading it again tells
    // which: the same content can be scrolled after all, anything else needs a new outline.
    const fresh = await requestExtraction(tabId)
    if (generation !== current) {
      return
    }
    if (fresh.fingerprint === page.fingerprint) {
      syncScroll()
      await attempt()
    } else {
      await prepare({ ...NOTHING_ASKED, quiet: false })
    }
  }

  const workerFailure = (): void => {
    store.setState({ signIn: { error: failure("unavailable"), phase: "failed" } })
  }

  // A sign-in that was refused by the API (the token rejected, or plan usage not permitted) left
  // an error on screen whose only control is to sign in again.
  const signInFailureShown = (): boolean => {
    const { run } = store.getState()
    return run.state === "error" && errorActions(run.error).signIn
  }

  // Carries on after a completed sign-in. A different account, or one that gained the permission,
  // already reopened the page through `applyAccount`. The same account signing in again changes
  // nothing the panel can see, so an outline the refused sign-in broke is offered again, or run if
  // this panel's own click asked for it. Points and explore results that failed the same way wait
  // for their Retry: the sign-in may have been made in another window, and a request is only ever
  // made for a click on the page it is for.
  const resumeAfterSignIn = async (): Promise<void> => {
    await recheckAccount()
    if (signInFailureShown()) {
      await openSession()
    }
  }

  const signIn = async (askAgain: boolean): Promise<void> => {
    const { account, page, tabId } = store.getState()
    const interrupted = signInFailureShown() && outlineStarted && fromClick
    if ((wantsRun || interrupted) && tabId !== null && page.state === "extracted") {
      afterSignIn = { fingerprint: page.fingerprint, tabId, url: pageURL(page.url) }
    }
    // The stored scopes can claim a permission the API no longer honours, so a refusal from the
    // API asks for consent again whatever they say.
    const reconsent = askAgain || (account.state === "signed-in" && !account.canCallModels)
    const reply = await sendToWorker({ reconsent, type: "worker/sign-in" })
    if (!reply?.started) {
      afterSignIn = null
      if (!reply) {
        workerFailure()
      }
    }
  }

  const signOut = async (): Promise<void> => {
    if (signingOut) {
      return
    }
    signingOut = true
    afterSignIn = null
    if (inFlight !== null || waiting !== null) {
      detach(prepare({ ...NOTHING_ASKED, quiet: false }))
    }
    wantsRun = false
    forgetClick()
    cancelListing()
    generation += 1
    endSession()
    store.setState({
      cache: null,
      compact: new Map(),
      explore: NO_PAGE.explore,
      exploring: NO_PAGE.exploring,
      outline: NO_PAGE.outline,
      pageCollapsed: NO_PAGE.pageCollapsed,
      related: NO_PAGE.related,
      run: NO_PAGE.run,
      usage: NO_USAGE,
    })
    try {
      // The reply comes once the worker has also tried to revoke the token. Seeing the
      // credentials go, in the storage listener, is what ends the sign-out here.
      const reply = await sendToWorker({ type: "worker/sign-out" })
      if (!reply?.signedOut) {
        workerFailure()
      }
    } catch {
      workerFailure()
    } finally {
      if (signingOut) {
        // The credentials were never seen to go: the worker failed, or they were already gone.
        signingOut = false
        await recheckAccount()
        if (store.getState().account.state === "signed-in") {
          await openSession()
        }
      }
    }
  }

  // Waits until `done` holds on the store while the same page session stays active.
  const waitOnSession = (
    target: number,
    done: (state: PanelState) => boolean
  ): Promise<boolean> => {
    if (generation !== target) {
      return Promise.resolve(false)
    }
    if (done(store.getState())) {
      return Promise.resolve(true)
    }
    const { promise, resolve } = Promise.withResolvers<boolean>()
    const unsubscribe = store.subscribe((state) => {
      if (generation !== target) {
        unsubscribe()
        resolve(false)
      } else if (done(state)) {
        unsubscribe()
        resolve(true)
      }
    })
    return promise
  }

  const expandSectionsForCopy = (keys: readonly number[]): void => {
    const current = store.getState()
    const nextExpanded = new Set(current.expanded)
    for (const start of keys) {
      nextExpanded.add(start)
    }
    if (nextExpanded.size !== current.expanded.size) {
      setExpanded(nextExpanded)
    }
    for (const start of keys) {
      if (store.getState().compact.get(start)?.status === "error") {
        pageSession?.retryCompact(start)
      }
    }
  }

  const preparePageCopy = async (initial: PanelState): Promise<boolean> => {
    if (initial.page.state !== "extracted") {
      return true
    }
    if (pageSession === null) {
      return false
    }
    const target = generation
    if (initial.pageCollapsed && !isPageBusy(initial)) {
      store.setState({ pageCollapsed: false })
    }
    if (initial.run.state === "none") {
      if (initial.account.state !== "signed-in" || !initial.account.canCallModels) {
        return false
      }
      outlineStarted = true
      await pageSession.outline()
    }
    if (!(await waitOnSession(target, (state) => state.run.state !== "outlining"))) {
      return false
    }
    const { keys } = store.getState().outline
    if (keys.length === 0) {
      return true
    }
    expandSectionsForCopy(keys)
    return await waitOnSession(target, (state) =>
      state.outline.keys.every((start) => isSectionSettled(state, start))
    )
  }

  const prepareSectionCopy = async (initial: PanelState, start: number): Promise<boolean> => {
    const row = initial.outline.rows.get(start)
    if (row === undefined || initial.compact.get(start)?.status === "ready") {
      return true
    }
    if (pageSession === null) {
      return false
    }
    const target = generation
    expandSectionsForCopy([start])
    return await waitOnSession(target, (state) => isSectionSettled(state, start))
  }

  const prepareCopy = (id: string): Promise<boolean> => {
    const initial = store.getState()
    if (id === PAGE) {
      return preparePageCopy(initial)
    }
    if (isSection(id)) {
      return prepareSectionCopy(initial, Number(id))
    }
    return Promise.resolve(true)
  }

  return {
    outline: () => {
      detach(prepare({ click: null, quiet: false, run: true, trigger: "outline" }))
    },
    prepareCopy,
    retry: () => {
      const { outline, page, run } = store.getState()
      const partial = run.state === "error" && outline.keys.length > 0 && pageSession !== null
      if (page.state === "extracted" && partial) {
        detach(pageSession?.retryFailed() ?? Promise.resolve())
      } else {
        const again = wantsRun || outlineStarted
        detach(prepare({ click: null, quiet: false, run: again, trigger: "retry" }))
      }
    },
    retryCompact: (start) => pageSession?.retryCompact(start),
    retryRelated: () => pageSession?.findRelated(),
    explore: (path) => {
      const state = store.getState()
      if (state.explore.get(path)?.status === "error") {
        pageSession?.retryExplore(path)
        remember()
        return
      }
      // A node below a failure would wait for a request that never comes: its parent is retried.
      if (belowFailure(state, path)) {
        return
      }
      setExploring(new Set(store.getState().exploring).add(path))
      pageSession?.syncExplore()
    },
    collapse: (path) => {
      const exploring = new Set(store.getState().exploring)
      if (exploring.delete(path)) {
        setExploring(exploring)
      }
    },
    stopExplore: (path) => pageSession?.stopExplore(path),
    openPage: (url) => {
      const { currentURL, tabId, trail } = store.getState()
      const target = nodeURL(url)
      if (tabId === null || target === null || target === currentURL) {
        return
      }
      if (nodeAt(trail, target) === undefined) {
        return
      }
      const destination = preferArxivHTML(target)
      if (destination === currentURL) {
        return
      }
      // The click asks for the page it leads to, as a toolbar click does: what is being read now
      // is left behind, and the run is carried across the navigation and any redirect.
      const at = Date.now()
      preparations += 1
      inFlight = null
      forgetWait()
      const opening: Owed = {
        at,
        committed: false,
        preparation: { click: { at }, quiet: true, run: true, trigger: "open-page" },
        to: destination,
      }
      owed = opening
      if (destination !== target) {
        store.setState((state) => ({ trail: redirect(state.trail, target, destination) }))
      }
      void chrome.tabs.update(tabId, { url: destination }).catch(() => {
        // The tab never went; the click is not left for another navigation to spend.
        if (owed === opening) {
          forgetClick()
        }
        // A wait this click ended is not left on screen with nothing behind it.
        if (store.getState().page.state === "waiting") {
          detach(prepare({ ...NOTHING_ASKED, quiet: false }))
        }
      })
    },
    setView: (view) => store.setState({ view }),
    stopRelated: () => pageSession?.stopRelated(),
    zoomIn: () => {
      if (isPageBusy(store.getState())) {
        return
      }
      store.setState({ pageCollapsed: false })
    },
    zoomOut: () => {
      const state = store.getState()
      if (isPageBusy(state)) {
        return
      }
      store.setState({ pageCollapsed: true })
      if (state.related.status === "idle" && !state.trail.some((node) => node.related === true)) {
        pageSession?.findRelated()
      }
    },
    stop: () => {
      if (waiting === null) {
        pageSession?.stop()
      } else {
        endWait()
      }
    },
    saveSetting: (name, value) => {
      store.setState({ settingsSaveFailed: false })
      void writeSetting(settingsRecord, name, value, webLock).catch(() => {
        store.setState({ settingsSaveFailed: true })
      })
    },
    scrollTo: (start, end) => {
      detach(scrollTo(start, end))
    },
    signIn: (reconsent) => {
      void signIn(reconsent).catch(workerFailure)
    },
    signOut: () => {
      detach(signOut())
    },
    toggleSettings: () => {
      store.setState((state) => ({ settingsOpen: !state.settingsOpen }))
    },
    toggle: (start) => {
      const expanded = new Set(store.getState().expanded)
      if (!expanded.delete(start)) {
        expanded.add(start)
      }
      setExpanded(expanded)
    },
  }
}
