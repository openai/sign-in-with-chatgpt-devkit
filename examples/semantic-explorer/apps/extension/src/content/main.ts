/**
 * Content script entry. Injected on demand with `chrome.scripting.executeScript`, never declared in
 * the manifest; see `../messages.ts` for the protocol.
 */
import type {
  ContentEvent,
  ContentFailure,
  ContentRequest,
  ContentResponseMap,
  ExtractResponse,
  ImageRequest,
  ImageResponse,
  InlineIntent,
  InlineRequest,
  InlineResponse,
  ScrollToRequest,
  ScrollToResponse,
  ViewportBlockEvent,
} from "../messages"
import {
  INLINE_PORT,
  PROTOCOL_VERSION,
  contentFailure,
  isContentRequest,
  isContentRequestType,
} from "../messages"
import { createContentWaiter } from "./await-content"
import { checkMarkersOf } from "./check-markers"
import { attributeOf, isConnected, rootOf, titleOf } from "./dom"
import { descriptionOf } from "./dom-rules"
import type { Extraction } from "./extract"
import { extractMainContent } from "./extract"
import { MAX_HIGHLIGHTED, flashHighlight } from "./highlight"
import { imageIdentity } from "./images"
import { createInlineView } from "./inline"
import { readPicture } from "./picture"
import { NO_MARKERS, readinessOf } from "./readiness"
import { scrollToTarget } from "./scroll"
import { createScrollSync } from "./scroll-sync"

type ContentReply = ContentResponseMap[keyof ContentResponseMap]

const emit = async (event: ContentEvent): Promise<void> => {
  try {
    await chrome.runtime.sendMessage(event)
  } catch {
    // No extension page is listening, which is normal while the panel is closed.
  }
}

// When the extension is reloaded or updated this script lives on in the page, cut off from it:
// `chrome.runtime.id` is then gone, although lib.chrome types it as always present.
const isOrphaned = (): boolean => {
  const id: string | undefined = chrome.runtime.id
  return id === undefined
}

const emitIntent = (intent: InlineIntent, fingerprint: string): void => {
  if (!isOrphaned()) {
    void emit({ fingerprint, intent, type: "content/inline-intent" })
  }
}

const install = (): void => {
  const installId = crypto.randomUUID()
  const sync = createScrollSync()
  let extraction: Extraction | undefined
  let syncEnabled = false
  /** Counts scroll-to requests, so a request can tell whether a later one has replaced it. */
  let scrolls = 0

  const reportViewportBlock = (index: number): void => {
    if (isOrphaned()) {
      // Nothing can turn sync off any more, so it turns itself off.
      sync.stop()
      return
    }
    if (extraction === undefined) {
      return
    }
    const event: ViewportBlockEvent = {
      fingerprint: extraction.fingerprint,
      index,
      type: "content/viewport-block",
    }
    void emit(event)
  }

  const startSync = (): void => {
    if (syncEnabled && extraction !== undefined) {
      sync.start(inline.standIns(extraction.targets), reportViewportBlock)
    }
  }

  const inline = createInlineView({
    changed: () => startSync(),
    emit: emitIntent,
    reextract: () => {
      extraction = extractMainContent(document)
      return extraction
    },
  })

  const extract = (): ExtractResponse => {
    const previous = extraction?.fingerprint
    extraction = inline.measure(() => extractMainContent(document))
    // The page now holds other content than the outline inline view shows.
    if (inline.active() && extraction.fingerprint !== previous) {
      inline.off()
      emitIntent({ kind: "off", reason: "replaced" }, previous ?? "")
    }
    startSync()
    // lib.dom types the root element as always present, but a page can remove it.
    const root: HTMLElement | null = rootOf(document)
    const markers = root === null ? NO_MARKERS : checkMarkersOf(root)
    return {
      blocks: extraction.blocks,
      readiness: readinessOf(markers, extraction.blocks),
      durationMs: extraction.durationMs,
      fingerprint: extraction.fingerprint,
      lang: root === null ? "" : (attributeOf(root, "lang") ?? ""),
      description: descriptionOf(document),
      title: titleOf(document),
      url: location.href,
    }
  }

  const waiter = createContentWaiter(document, extract)

  const scrollTo = async (request: ScrollToRequest): Promise<ScrollToResponse> => {
    if (extraction === undefined) {
      return { ok: false, reason: "not-extracted" }
    }
    if (request.fingerprint !== extraction.fingerprint) {
      return { ok: false, reason: "stale" }
    }
    if (request.end > extraction.targets.length) {
      return { ok: false, reason: "out-of-range" }
    }
    // In inline view a section's blocks are hidden: the plan says what the reader sees instead.
    const { first, highlighted } = inline.scrollPlan(
      request.start,
      Math.min(request.end, request.start - 1 + MAX_HIGHLIGHTED),
      extraction.targets
    )
    if (first === undefined) {
      return { ok: false, reason: "out-of-range" }
    }
    scrolls += 1
    const mine = scrolls
    const isLatest = (): boolean =>
      mine === scrolls && extraction?.fingerprint === request.fingerprint
    const rect = await scrollToTarget(first, isLatest)
    if (rect === undefined || request.fingerprint !== extraction.fingerprint) {
      // The page re-rendered or hid the block since it was extracted.
      return { ok: false, reason: "stale" }
    }
    // After the scroll, so the reader sees the highlight where they land. A request overtaken by a
    // later one leaves both the position and the highlight to that one, and reports where its own
    // block ended up.
    if (isLatest()) {
      flashHighlight(highlighted)
    }
    return { ok: true, rect, viewport: { height: innerHeight, width: innerWidth } }
  }

  const image = async (request: ImageRequest): Promise<ImageResponse> => {
    if (extraction === undefined) {
      return { ok: false, reason: "not-extracted" }
    }
    if (request.fingerprint !== extraction.fingerprint) {
      return { ok: false, reason: "stale" }
    }
    if (request.index > extraction.blocks.length) {
      return { ok: false, reason: "out-of-range" }
    }
    const picture = extraction.images[request.index - 1]
    if (picture === undefined) {
      return { ok: false, reason: "not-image" }
    }
    // The page may have re-rendered the figure since it was extracted, or put another picture in
    // the same element: those pixels are not the block's.
    const isSame =
      isConnected(picture) && imageIdentity(picture) === extraction.identities[request.index - 1]
    return isSame ? await readPicture(picture) : { ok: false, reason: "stale" }
  }

  const setSync = (enabled: boolean): ContentResponseMap["content/scroll-sync"] => {
    syncEnabled = enabled
    if (enabled) {
      startSync()
    } else {
      sync.stop()
    }
    return { enabled }
  }

  const showInline = (request: InlineRequest): InlineResponse =>
    extraction === undefined
      ? { ok: false, reason: "not-extracted" }
      : inline.apply(request.snapshot, extraction)

  const respond = (request: ContentRequest): ContentReply | Promise<ContentReply> => {
    switch (request.type) {
      case "content/ping": {
        return { installId, protocol: PROTOCOL_VERSION }
      }
      case "content/extract": {
        return extract()
      }
      case "content/await-content": {
        return waiter.wait(request.waitMs)
      }
      case "content/scroll-to": {
        return scrollTo(request)
      }
      case "content/scroll-sync": {
        return setSync(request.enabled)
      }
      case "content/image": {
        return image(request)
      }
      case "content/inline": {
        return showInline(request)
      }
      case "content/inline-off": {
        return inline.off()
      }
      default: {
        return request satisfies never
      }
    }
  }

  // Every request gets an answer. This script runs on pages nobody has tested it against, and a
  // handler that throws would otherwise leave the sender waiting on a channel that never closes.
  const answer = async (request: ContentRequest): Promise<ContentReply | ContentFailure> => {
    try {
      return await respond(request)
    } catch (error) {
      return contentFailure(error instanceof Error ? error.message : String(error))
    }
  }

  // The panel holds this port open while inline view is on; the latest one is the one that counts.
  let inlinePort: chrome.runtime.Port | undefined
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== INLINE_PORT) {
      return
    }
    inlinePort = port
    port.onDisconnect.addListener(() => {
      if (inlinePort === port) {
        inlinePort = undefined
        inline.off()
      }
    })
  })

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!isContentRequest(message)) {
      // A request of ours with bad fields gets a failure, so the sender does not wait on it.
      if (isContentRequestType(message)) {
        sendResponse(contentFailure("Malformed request"))
      }
      return false
    }
    // Returning true keeps the channel open for the asynchronous reply (Chrome 120 has no
    // promise-returning listeners).
    void answer(message).then(sendResponse)
    return true
  })
}

// executeScript may run this file again in the same isolated world. The first injection's listener
// and index map must survive, so a later injection of the same protocol does nothing. The version
// is kept on the isolated world's global, which only this extension's scripts share. A script of
// an older build (no version there) cannot be removed, but a newer one installs beside it and is
// the only one that understands the newer requests.
const INSTALLED = "openSemanticZoomProtocol"
const installedProtocol = Number(Object.getOwnPropertyDescriptor(globalThis, INSTALLED)?.value ?? 0)
if (installedProtocol < PROTOCOL_VERSION) {
  Object.defineProperty(globalThis, INSTALLED, { configurable: true, value: PROTOCOL_VERSION })
  install()
}
