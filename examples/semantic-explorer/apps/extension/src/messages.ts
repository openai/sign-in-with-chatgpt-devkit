/**
 * The typed protocol between extension pages (side panel, background) and the content script.
 *
 * The content script is not declared in the manifest. Callers inject it on demand with
 * {@link injectContentScript} and then talk to it through the send functions below, so no caller
 * builds a message object by hand. Everything in this module except the send functions is free of
 * `chrome` access, so tests and the content script can import it without an extension context.
 */
import type { Block } from "@semantic-explorer/outline/block"

/** Path of the built content script inside the extension, as `chrome.scripting` expects it. */
export const CONTENT_SCRIPT_FILE = "src/content/main.js"

/** A rectangle in CSS pixels relative to the viewport, as `getBoundingClientRect` reports it. */
export type ViewportRect = {
  readonly top: number
  readonly left: number
  readonly width: number
  readonly height: number
}

/** Asks whether the content script is installed in the tab. */
export type PingRequest = { readonly type: "content/ping" }

/** Asks for the page's main content as blocks. Replaces the previous extraction's index map. */
export type ExtractRequest = { readonly type: "content/extract" }

/** The longest a {@link AwaitContentRequest} may ask the page to wait. */
export const MAX_CONTENT_WAIT_MS = 180_000

/**
 * Asks for the page's main content once it is there, as {@link ExtractRequest} does: at once when
 * it is, otherwise when a bot check has gone and the text has settled, or after `waitMs` whatever
 * the page shows. The reply's `readiness` says which. Only one wait runs at a time in a page; a
 * new one answers the previous one at once. A page replaced by a new document never answers.
 */
export type AwaitContentRequest = {
  readonly type: "content/await-content"
  readonly waitMs: number
}

/**
 * Asks the content script to scroll the page to blocks `start`..`end` (1-based, inclusive) of the
 * extraction identified by `fingerprint`, and to highlight them briefly.
 */
export type ScrollToRequest = {
  readonly type: "content/scroll-to"
  readonly start: number
  readonly end: number
  readonly fingerprint: string
}

/** Turns reporting of the block at the top of the viewport on or off. */
export type ScrollSyncRequest = { readonly type: "content/scroll-sync"; readonly enabled: boolean }

/**
 * Asks for the pixels of image block `index` (1-based) of the extraction identified by
 * `fingerprint`, as the page already has them: no new request is made for the image.
 */
export type ImageRequest = {
  readonly type: "content/image"
  readonly index: number
  readonly fingerprint: string
}

/** A point of a section, as inline view shows it. `path` is the panel's explore path. */
export type InlinePoint = {
  readonly path: string
  readonly text: string
  /** The point's source blocks, 1-based and inside its section. */
  readonly start: number
  readonly end: number
}

/** One section of the outline, as inline view shows it. */
export type InlineSection = {
  /** The section's first block; the section's key. */
  readonly start: number
  /** Its last block. It may still move while `final` is false. */
  readonly end: number
  readonly final: boolean
  readonly heading: string
  readonly gist: string
  readonly gistStatus: "streaming" | "done" | "failed"
  /** Whether the reader opened its points. */
  readonly open: boolean
  readonly pointsStatus: "idle" | "streaming" | "ready" | "error"
  /** The points, every part in page order; empty while the section is closed. */
  readonly points: readonly InlinePoint[]
}

/** A bullet found beyond the page. `link.url` is an absolute http(s) URL. */
export type InlineBullet = {
  readonly text: string
  readonly link?: { readonly title: string; readonly url: string }
}

/** What was found beyond the page for one point or bullet, by its path. */
export type InlineExplore = {
  readonly path: string
  /** Whether the reader opened it. Only open nodes show their bullets. */
  readonly open: boolean
  readonly status: "idle" | "searching" | "streaming" | "ready" | "error"
  readonly bullets: readonly InlineBullet[]
}

/**
 * Everything inline view shows, for the extraction `fingerprint`. Sections are in page order and
 * do not overlap. `seq` grows with every snapshot sent; the page ignores one older than the last.
 */
export type InlineSnapshot = {
  readonly seq: number
  readonly fingerprint: string
  readonly sections: readonly InlineSection[]
  readonly explore: readonly InlineExplore[]
}

/** Turns inline view on, or brings it up to date with `snapshot`. */
export type InlineRequest = { readonly type: "content/inline"; readonly snapshot: InlineSnapshot }

/**
 * The name of the port the panel holds open to the tab while inline view is on. When it closes
 * (the panel was closed or reloaded), the page restores itself, since nothing could answer its
 * carets any more.
 */
export const INLINE_PORT = "content/inline"

/** Turns inline view off and restores the page. Harmless when it is already off. */
export type InlineOffRequest = { readonly type: "content/inline-off" }

/**
 * Reply to {@link InlineRequest}. "not-extracted" and "stale": the page has no extraction with that
 * fingerprint. `durationMs` is the time the update took inside the page.
 */
export type InlineResponse =
  | { readonly ok: true; readonly durationMs: number }
  | { readonly ok: false; readonly reason: "not-extracted" | "stale" }

/** Reply to {@link InlineOffRequest}: whether inline view was on. */
export type InlineOffResponse = { readonly wasOn: boolean; readonly durationMs: number }

/** Every request the content script accepts. */
export type ContentRequest =
  | PingRequest
  | ExtractRequest
  | AwaitContentRequest
  | ScrollToRequest
  | ScrollSyncRequest
  | ImageRequest
  | InlineRequest
  | InlineOffRequest

/**
 * The protocol version the content script speaks. A script from an older build answers a ping
 * without it, or with a lower number, and is injected again.
 */
export const PROTOCOL_VERSION = 4

/** Reply to {@link PingRequest}. `installId` stays the same across repeated injections. */
export type PingResponse = { readonly installId: string; readonly protocol: number }

/**
 * Whether what the page shows is its content. "challenge": a bot check stands in front of it.
 * "thin": next to no text, as an app shell has before it renders, or a page that is just short.
 */
export type Readiness = "ready" | "challenge" | "thin"

const READINESS: readonly Readiness[] = ["ready", "challenge", "thin"]

/** Reply to {@link ExtractRequest}. `blocks` is empty when the page has no extractable text. */
export type ExtractResponse = {
  readonly blocks: readonly Block[]
  readonly readiness: Readiness
  readonly url: string
  readonly title: string
  /**
   * What the page says about itself in its meta description (or its preview one), cleaned up; ""
   * when it says nothing that the title does not.
   */
  readonly description: string
  /** The document's `lang` attribute, or "" when the page does not declare one. */
  readonly lang: string
  /** Fast non-cryptographic hash of the block kinds and texts, for cache keys and staleness. */
  readonly fingerprint: string
  /** Time spent turning the DOM into blocks, measured inside the page. */
  readonly durationMs: number
}

/**
 * Why a scroll request could not be carried out. "stale" covers both a fingerprint that is not the
 * current extraction's and a start block the page has since removed, replaced or hidden; either
 * way the page needs extracting again.
 */
export type ScrollFailure = "not-extracted" | "stale" | "out-of-range"

/**
 * Reply to {@link ScrollToRequest}, sent once the scroll has settled. `rect` is the start block's
 * final position in the viewport. A request overtaken by a later one also replies `ok`, with where
 * its block ended up, which is then usually off screen: the later request owns the scroll position
 * and the highlight.
 */
export type ScrollToResponse =
  | {
      readonly ok: true
      readonly rect: ViewportRect
      readonly viewport: { readonly width: number; readonly height: number }
    }
  | { readonly ok: false; readonly reason: ScrollFailure }

/**
 * Why the page could not hand over an image. "not-image": the block is not an image block.
 * "not-loaded": the image has not finished loading or failed to. "tainted": the image is
 * cross-origin without CORS, so the page may not read its pixels. After either of the last two,
 * fetching the block's `src` from an extension page is the fallback.
 */
export type ImageFailure =
  | "not-extracted"
  | "stale"
  | "out-of-range"
  | "not-image"
  | "not-loaded"
  | "tainted"

/**
 * Reply to {@link ImageRequest}. `dataURL` is a JPEG with transparent areas on white, scaled down
 * (never up) so its longest side is at most 1024 px; `width` and `height` are its size.
 */
export type ImageResponse =
  | {
      readonly ok: true
      readonly dataURL: string
      readonly width: number
      readonly height: number
    }
  | { readonly ok: false; readonly reason: ImageFailure }

/** Reply to {@link ScrollSyncRequest}: whether sync is now on. */
export type ScrollSyncResponse = { readonly enabled: boolean }

/**
 * Reply to any request the content script failed to carry out because handling it threw. The send
 * functions below turn it into a rejection, so callers never see it as a resolved value.
 */
export type ContentFailure = { readonly failed: true; readonly message: string }

/** The reply type for each request type. */
export type ContentResponseMap = {
  readonly "content/ping": PingResponse
  readonly "content/extract": ExtractResponse
  readonly "content/await-content": ExtractResponse
  readonly "content/scroll-to": ScrollToResponse
  readonly "content/scroll-sync": ScrollSyncResponse
  readonly "content/image": ImageResponse
  readonly "content/inline": InlineResponse
  readonly "content/inline-off": InlineOffResponse
}

/** The reply type for request `R`. */
export type ContentResponse<R extends ContentRequest> = ContentResponseMap[R["type"]]

/**
 * Pushed by the content script while scroll sync is on, whenever the block at the top of the
 * viewport changes. Arrives on `chrome.runtime.onMessage` in every extension page.
 */
export type ViewportBlockEvent = {
  readonly type: "content/viewport-block"
  readonly index: number
  readonly fingerprint: string
}

/**
 * What the reader asked for in inline view. The page never changes the outline itself: it asks the
 * panel, and the next snapshot shows the result. "off" ends inline view: `user` clicked "Show
 * original page", `replaced` means the page's content changed under it, `unstable` that the page
 * kept undoing it. The page has already restored itself when it sends "off".
 */
export type InlineIntent =
  | { readonly kind: "toggle-section"; readonly start: number }
  /** The section's points failed and the reader asked again. */
  | { readonly kind: "retry-points"; readonly start: number }
  | { readonly kind: "explore"; readonly path: string }
  | { readonly kind: "collapse"; readonly path: string }
  | { readonly kind: "off"; readonly reason: "user" | "replaced" | "unstable" }

/** Pushed by the content script when the reader acts on inline view. */
export type InlineIntentEvent = {
  readonly type: "content/inline-intent"
  readonly fingerprint: string
  readonly intent: InlineIntent
}

/** Every event the content script pushes. */
export type ContentEvent = ViewportBlockEvent | InlineIntentEvent

/** Builds a {@link PingRequest}. */
export const pingRequest = (): PingRequest => ({ type: "content/ping" })

/** Builds an {@link ExtractRequest}. */
export const extractRequest = (): ExtractRequest => ({ type: "content/extract" })

/** Builds an {@link AwaitContentRequest}. */
export const awaitContentRequest = (waitMs: number): AwaitContentRequest => ({
  type: "content/await-content",
  waitMs,
})

/** Builds a {@link ScrollToRequest} for blocks `start`..`end` of the extraction `fingerprint`. */
export const scrollToRequest = (
  start: number,
  end: number,
  fingerprint: string
): ScrollToRequest => ({
  end,
  fingerprint,
  start,
  type: "content/scroll-to",
})

/** Builds an {@link ImageRequest} for image block `index` of the extraction `fingerprint`. */
export const imageRequest = (index: number, fingerprint: string): ImageRequest => ({
  fingerprint,
  index,
  type: "content/image",
})

/** Builds a {@link ScrollSyncRequest}. */
export const scrollSyncRequest = (enabled: boolean): ScrollSyncRequest => ({
  enabled,
  type: "content/scroll-sync",
})

const hasType = (value: unknown): value is { readonly type: string } =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"

const isBlockIndex = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1

const isScrollToRequest = (value: unknown): value is ScrollToRequest =>
  hasType(value) &&
  value.type === "content/scroll-to" &&
  "start" in value &&
  "end" in value &&
  "fingerprint" in value &&
  isBlockIndex(value.start) &&
  isBlockIndex(value.end) &&
  value.start <= value.end &&
  typeof value.fingerprint === "string"

const isAwaitContentRequest = (value: unknown): value is AwaitContentRequest =>
  hasType(value) &&
  value.type === "content/await-content" &&
  "waitMs" in value &&
  typeof value.waitMs === "number" &&
  value.waitMs > 0 &&
  value.waitMs <= MAX_CONTENT_WAIT_MS

const isImageRequest = (value: unknown): value is ImageRequest =>
  hasType(value) &&
  value.type === "content/image" &&
  "index" in value &&
  "fingerprint" in value &&
  isBlockIndex(value.index) &&
  typeof value.fingerprint === "string"

const isScrollSyncRequest = (value: unknown): value is ScrollSyncRequest =>
  hasType(value) &&
  value.type === "content/scroll-sync" &&
  "enabled" in value &&
  typeof value.enabled === "boolean"

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null

const isString = (value: unknown): value is string => typeof value === "string"

const isOneOf = <T extends string>(values: readonly T[], value: unknown): value is T =>
  values.some((candidate) => candidate === value)

const isArrayOf = <T>(value: unknown, guard: (item: unknown) => item is T): value is T[] =>
  Array.isArray(value) && value.every((item) => guard(item))

const isWebURL = (value: unknown): value is string =>
  isString(value) &&
  URL.canParse(value) &&
  (value.startsWith("https://") || value.startsWith("http://"))

const isRange = (value: unknown): value is { readonly start: number; readonly end: number } =>
  isObject(value) &&
  "start" in value &&
  "end" in value &&
  isBlockIndex(value.start) &&
  isBlockIndex(value.end) &&
  value.start <= value.end

const isInlinePoint = (value: unknown): value is InlinePoint =>
  isObject(value) &&
  "path" in value &&
  "text" in value &&
  isString(value.path) &&
  isString(value.text) &&
  isRange(value)

const isInlineSection = (value: unknown): value is InlineSection =>
  isObject(value) &&
  isRange(value) &&
  "final" in value &&
  "heading" in value &&
  "gist" in value &&
  "gistStatus" in value &&
  "open" in value &&
  "pointsStatus" in value &&
  "points" in value &&
  typeof value.final === "boolean" &&
  isString(value.heading) &&
  isString(value.gist) &&
  isOneOf(["streaming", "done", "failed"], value.gistStatus) &&
  typeof value.open === "boolean" &&
  isOneOf(["idle", "streaming", "ready", "error"], value.pointsStatus) &&
  isArrayOf(value.points, isInlinePoint)

const isInlineLink = (value: unknown): value is InlineBullet["link"] =>
  isObject(value) &&
  "title" in value &&
  "url" in value &&
  isString(value.title) &&
  isWebURL(value.url)

const isInlineBullet = (value: unknown): value is InlineBullet =>
  isObject(value) &&
  "text" in value &&
  isString(value.text) &&
  (!("link" in value) || value.link === undefined || isInlineLink(value.link))

const isInlineExplore = (value: unknown): value is InlineExplore =>
  isObject(value) &&
  "path" in value &&
  "open" in value &&
  "status" in value &&
  "bullets" in value &&
  isString(value.path) &&
  typeof value.open === "boolean" &&
  isOneOf(["idle", "searching", "streaming", "ready", "error"], value.status) &&
  isArrayOf(value.bullets, isInlineBullet)

// Sections in page order, none overlapping the next.
const isInPageOrder = (sections: readonly InlineSection[]): boolean =>
  sections.every((section, position) => {
    const previous = sections[position - 1]
    return previous === undefined || previous.end < section.start
  })

const isInlineSnapshot = (value: unknown): value is InlineSnapshot =>
  isObject(value) &&
  "seq" in value &&
  "fingerprint" in value &&
  "sections" in value &&
  "explore" in value &&
  typeof value.seq === "number" &&
  isString(value.fingerprint) &&
  isArrayOf(value.sections, isInlineSection) &&
  isInPageOrder(value.sections) &&
  isArrayOf(value.explore, isInlineExplore)

const isInlineRequest = (value: unknown): value is InlineRequest =>
  hasType(value) &&
  value.type === "content/inline" &&
  "snapshot" in value &&
  isInlineSnapshot(value.snapshot)

const REQUEST_TYPES: ReadonlySet<string> = new Set([
  "content/ping",
  "content/extract",
  "content/await-content",
  "content/scroll-to",
  "content/scroll-sync",
  "content/image",
  "content/inline",
  "content/inline-off",
])

/**
 * True when `value` claims to be a content request by its type, well formed or not. The content
 * script answers a malformed one with a {@link ContentFailure} rather than leaving it unanswered.
 */
export const isContentRequestType = (value: unknown): value is { readonly type: string } =>
  hasType(value) && REQUEST_TYPES.has(value.type)

/** True when `value` is a well-formed {@link ContentRequest}. The content script's boundary check. */
export const isContentRequest = (value: unknown): value is ContentRequest =>
  hasType(value) &&
  (value.type === "content/ping" ||
    value.type === "content/extract" ||
    value.type === "content/inline-off" ||
    isAwaitContentRequest(value) ||
    isScrollToRequest(value) ||
    isScrollSyncRequest(value) ||
    isImageRequest(value) ||
    isInlineRequest(value))

/** Builds an {@link InlineRequest}. */
export const inlineRequest = (snapshot: InlineSnapshot): InlineRequest => ({
  snapshot,
  type: "content/inline",
})

/** Builds an {@link InlineOffRequest}. */
export const inlineOffRequest = (): InlineOffRequest => ({ type: "content/inline-off" })

const isInlineIntent = (value: unknown): value is InlineIntent => {
  if (!isObject(value) || !("kind" in value)) {
    return false
  }
  switch (value.kind) {
    case "toggle-section":
    case "retry-points": {
      return "start" in value && isBlockIndex(value.start)
    }
    case "explore":
    case "collapse": {
      return "path" in value && isString(value.path)
    }
    case "off": {
      return "reason" in value && isOneOf(["user", "replaced", "unstable"], value.reason)
    }
    default: {
      return false
    }
  }
}

const isInlineIntentEvent = (value: unknown): value is InlineIntentEvent =>
  hasType(value) &&
  value.type === "content/inline-intent" &&
  "fingerprint" in value &&
  "intent" in value &&
  isString(value.fingerprint) &&
  isInlineIntent(value.intent)

const isNumber = (value: unknown): value is number => typeof value === "number"

const isBlock = (value: unknown): value is Block =>
  isObject(value) &&
  "index" in value &&
  "kind" in value &&
  "level" in value &&
  "text" in value &&
  isBlockIndex(value.index) &&
  isString(value.kind) &&
  isNumber(value.level) &&
  isString(value.text)

const isExtractResponse = (value: unknown): value is ExtractResponse =>
  isObject(value) &&
  "description" in value &&
  isString(value.description) &&
  "blocks" in value &&
  "url" in value &&
  "title" in value &&
  "lang" in value &&
  "fingerprint" in value &&
  "durationMs" in value &&
  "readiness" in value &&
  isOneOf(READINESS, value.readiness) &&
  Array.isArray(value.blocks) &&
  value.blocks.every((block) => isBlock(block)) &&
  isString(value.url) &&
  isString(value.title) &&
  isString(value.lang) &&
  isString(value.fingerprint) &&
  isNumber(value.durationMs)

// `{ ok: false, reason }` with one of `reasons`, or what `isOk` accepts.
const isOutcome = (
  value: unknown,
  reasons: readonly string[],
  isOk: () => boolean
): value is { readonly ok: boolean } => {
  if (!isObject(value) || !("ok" in value)) {
    return false
  }
  if (value.ok === false) {
    return "reason" in value && isString(value.reason) && reasons.includes(value.reason)
  }
  return value.ok === true && isOk()
}

const isRect = (value: unknown): value is ViewportRect =>
  isObject(value) &&
  "top" in value &&
  "left" in value &&
  "width" in value &&
  "height" in value &&
  isNumber(value.top) &&
  isNumber(value.left) &&
  isNumber(value.width) &&
  isNumber(value.height)

/** True when `reply` has the form of the reply to `request`. */
export const isReplyTo = <R extends ContentRequest>(
  request: R,
  reply: unknown
): reply is ContentResponse<R> => {
  if (!isObject(reply)) {
    return false
  }
  switch (request.type) {
    case "content/ping": {
      return (
        "installId" in reply &&
        "protocol" in reply &&
        isString(reply.installId) &&
        reply.protocol === PROTOCOL_VERSION
      )
    }
    case "content/extract":
    case "content/await-content": {
      return isExtractResponse(reply)
    }
    case "content/scroll-to": {
      return isOutcome(
        reply,
        ["not-extracted", "stale", "out-of-range"],
        () => "rect" in reply && "viewport" in reply && isRect(reply.rect)
      )
    }
    case "content/scroll-sync": {
      return "enabled" in reply && typeof reply.enabled === "boolean"
    }
    case "content/image": {
      return isOutcome(
        reply,
        ["not-extracted", "stale", "out-of-range", "not-image", "not-loaded", "tainted"],
        () =>
          "dataURL" in reply &&
          "width" in reply &&
          "height" in reply &&
          isString(reply.dataURL) &&
          isNumber(reply.width) &&
          isNumber(reply.height)
      )
    }
    case "content/inline": {
      return isOutcome(
        reply,
        ["not-extracted", "stale"],
        () => "durationMs" in reply && isNumber(reply.durationMs)
      )
    }
    case "content/inline-off": {
      return (
        "wasOn" in reply &&
        "durationMs" in reply &&
        typeof reply.wasOn === "boolean" &&
        isNumber(reply.durationMs)
      )
    }
    default: {
      return false
    }
  }
}

/** Builds the {@link ContentFailure} for a request whose handling threw with `message`. */
export const contentFailure = (message: string): ContentFailure => ({ failed: true, message })

/** True when `value` is a {@link ContentFailure}. */
export const isContentFailure = (value: unknown): value is ContentFailure =>
  typeof value === "object" &&
  value !== null &&
  "failed" in value &&
  value.failed === true &&
  "message" in value &&
  typeof value.message === "string"

/** True when `value` is a well-formed {@link ContentEvent}. The receiving page's boundary check. */
export const isContentEvent = (value: unknown): value is ContentEvent =>
  isInlineIntentEvent(value) ||
  (hasType(value) &&
    value.type === "content/viewport-block" &&
    "index" in value &&
    "fingerprint" in value &&
    isBlockIndex(value.index) &&
    typeof value.fingerprint === "string")

/**
 * Sends `request` to the content script in the top frame of `tabId` and resolves with its typed
 * reply. Rejects when the content script is not installed in that tab, and when it answers with a
 * {@link ContentFailure}.
 */
export const sendToContent = async <R extends ContentRequest>(
  tabId: number,
  request: R
): Promise<ContentResponse<R>> => {
  const reply: unknown = await chrome.tabs.sendMessage(tabId, request, { frameId: 0 })
  if (isContentFailure(reply)) {
    throw new Error(reply.message)
  }
  // The page holds the other end: whatever answered is checked before anyone relies on it.
  if (!isReplyTo(request, reply)) {
    throw new Error(`The content script gave a malformed reply to ${request.type}`)
  }
  return reply
}

/** Resolves with the content script's install id, or `undefined` when it is not installed. */
export const pingContentScript = async (tabId: number): Promise<string | undefined> => {
  try {
    const { installId } = await sendToContent(tabId, pingRequest())
    return installId
  } catch {
    return undefined
  }
}

/**
 * Makes sure the content script is installed in the top frame of `tabId`. Safe to call before every
 * request: it injects only when a ping goes unanswered, and the script itself ignores a second
 * injection. Rejects on pages extensions cannot script (`chrome://`, the Web Store).
 */
export const injectContentScript = async (tabId: number): Promise<void> => {
  if ((await pingContentScript(tabId)) !== undefined) {
    return
  }
  await chrome.scripting.executeScript({ files: [CONTENT_SCRIPT_FILE], target: { tabId } })
}

/** Extracts the main content of `tabId`, injecting the content script first if needed. */
export const requestExtraction = async (tabId: number): Promise<ExtractResponse> => {
  await injectContentScript(tabId)
  return sendToContent(tabId, extractRequest())
}

/**
 * Extracts the main content of `tabId` once it is there, waiting up to `waitMs` inside the page;
 * see {@link AwaitContentRequest}. Rejects when the page is replaced by a new document meanwhile.
 */
export const awaitExtraction = async (tabId: number, waitMs: number): Promise<ExtractResponse> => {
  await injectContentScript(tabId)
  return sendToContent(tabId, awaitContentRequest(waitMs))
}

/**
 * Scrolls `tabId` to blocks `start`..`end` of the extraction `fingerprint` and resolves once the
 * scroll has settled.
 */
export const requestScrollTo = (
  tabId: number,
  start: number,
  end: number,
  fingerprint: string
): Promise<ScrollToResponse> => sendToContent(tabId, scrollToRequest(start, end, fingerprint))

/**
 * Asks the page in `tabId` for the pixels of image block `index` of the extraction `fingerprint`.
 * Useful when fetching the block's `src` fails or the block has none: the page has the image
 * already, with its own cookies and referrer.
 */
export const requestImage = (
  tabId: number,
  index: number,
  fingerprint: string
): Promise<ImageResponse> => sendToContent(tabId, imageRequest(index, fingerprint))

/**
 * Shows `snapshot` inline in `tabId`, turning inline view on if it is off. Intents arrive through
 * {@link onContentEvent} as {@link InlineIntentEvent}s.
 */
export const requestInline = (tabId: number, snapshot: InlineSnapshot): Promise<InlineResponse> =>
  sendToContent(tabId, inlineRequest(snapshot))

/** Turns inline view off in `tabId`, restoring the page. */
export const requestInlineOff = (tabId: number): Promise<InlineOffResponse> =>
  sendToContent(tabId, inlineOffRequest())

/** Opens the {@link INLINE_PORT} to the top frame of `tabId`. */
export const connectInline = (tabId: number): chrome.runtime.Port =>
  chrome.tabs.connect(tabId, { frameId: 0, name: INLINE_PORT })

/** Turns scroll sync on or off in `tabId`. Events arrive through {@link onContentEvent}. */
export const setScrollSync = (tabId: number, enabled: boolean): Promise<ScrollSyncResponse> =>
  sendToContent(tabId, scrollSyncRequest(enabled))

/**
 * Calls `listener` for every content event, with the id of the tab it came from. Returns a function
 * that removes the listener.
 */
export const onContentEvent = (
  listener: (event: ContentEvent, tabId: number) => void
): (() => void) => {
  const receive: Parameters<typeof chrome.runtime.onMessage.addListener>[0] = (message, sender) => {
    const tabId = sender.tab?.id
    if (tabId !== undefined && isContentEvent(message)) {
      listener(message, tabId)
    }
  }
  chrome.runtime.onMessage.addListener(receive)
  return () => chrome.runtime.onMessage.removeListener(receive)
}
