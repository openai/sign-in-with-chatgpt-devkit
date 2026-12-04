/** Scrolls a block to the top of whatever scrolls it, and reports where it landed. */
import type { ViewportRect } from "../messages"
import {
  clientHeightOf,
  isConnected,
  parentElementOf,
  rectOf,
  rootOf,
  scrollingElementOf,
  scrollElementTo,
  scrollHeightOf,
  scrollTopOf,
  targetRectOf,
} from "./dom"
import { hasVisibleBox } from "./dom-rules"
import type { ScrollTarget } from "./walk"

/** Gap between the top of the viewport (or a sticky header) and the block, in CSS pixels. */
const TOP_GAP = 12
/** Give up on a scroll, corrections included, after this long; the page may be fighting it. */
const SETTLE_TIMEOUT_MS = 3000
/** A scroll position unchanged for this many frames has settled. */
const STABLE_FRAMES = 8
/** A scroll that has not started moving after this long is not going to. */
const NO_START_MS = 500
/** How many times a settled scroll is re-aimed at a target that moved while the page scrolled. */
const MAX_CORRECTIONS = 2

const rootScroller = (): Element => scrollingElementOf(document) ?? rootOf(document)

const SCROLLABLE = new Set(["auto", "scroll", "overlay"])

const isScrollContainer = (element: Element): boolean =>
  scrollHeightOf(element) > clientHeightOf(element) + 1 &&
  SCROLLABLE.has(getComputedStyle(element).overflowY)

/**
 * The nearest ancestor that scrolls vertically, or the document's scrolling element. The body
 * counts: pages that set `overflow: hidden` on html and `overflow: auto` on body scroll the body.
 * A range's own parent counts too, since loose text can sit directly in a scrolling container.
 */
export const scrollContainerOf = (target: ScrollTarget): Element => {
  const root = rootScroller()
  const start = target instanceof Range ? target.startContainer : target
  let element = target instanceof Range && start instanceof Element ? start : parentElementOf(start)
  while (element !== null && element !== root) {
    if (isScrollContainer(element)) {
      return element
    }
    element = parentElementOf(element)
  }
  return root
}

const isTopBar = (element: Element): boolean => {
  const { position } = getComputedStyle(element)
  return position === "fixed" || position === "sticky"
}

/** Lowest bottom edge of a fixed or sticky bar crossing the line `y`, probed at three points. */
const barBottomAt = (y: number, left: number, right: number): number => {
  let bottom = 0
  for (const fraction of [0.25, 0.5, 0.75]) {
    for (const element of Document.prototype.elementsFromPoint.call(
      document,
      left + (right - left) * fraction,
      y
    )) {
      const rect = rectOf(element)
      // Bars taller than a third of the viewport are sidebars or overlays, not headers.
      if (rect.height < window.innerHeight / 3 && rect.bottom > bottom && isTopBar(element)) {
        bottom = Math.max(bottom, rect.bottom)
      }
    }
  }
  return bottom
}

/** Maximum number of stacked bars to look through, such as an announcement over a navbar. */
const MAX_STACKED_BARS = 4

/**
 * Height covered by fixed or sticky bars along the top edge. Probes again just below each bar
 * found, because sites stack separately positioned bars (VitePress puts a banner above its nav).
 */
export const topInset = (scroller: Element): number => {
  const rect = scroller === rootScroller() ? undefined : rectOf(scroller)
  const left = Math.max(0, rect?.left ?? 0)
  const right = Math.min(window.innerWidth, rect?.right ?? window.innerWidth)
  let inset = Math.max(0, rect?.top ?? 0)
  for (let bars = 0; bars < MAX_STACKED_BARS; bars += 1) {
    const next = barBottomAt(inset + 1, left, right)
    if (next <= inset) {
      return inset
    }
    inset = next
  }
  return inset
}

const prefersReducedMotion = (): boolean =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches

const destinationIn = (scroller: Element, target: ScrollTarget): number => {
  const containerTop = scroller === rootScroller() ? 0 : rectOf(scroller).top
  // Fixed bars cover the top of any container that starts under them, not only the window.
  const offset = TOP_GAP + Math.max(0, topInset(scroller) - containerTop)
  const top = targetRectOf(target).top - containerTop + scrollTopOf(scroller) - offset
  return Math.min(Math.max(0, top), scrollHeightOf(scroller) - clientHeightOf(scroller))
}

// Background tabs get no animation frames, so a timer keeps the poll moving there.
const nextFrame = (): Promise<number> => {
  const { promise, resolve } = Promise.withResolvers<number>()
  requestAnimationFrame(resolve)
  setTimeout(() => resolve(performance.now()), 100)
  return promise
}

/** Where a settle poll has got to: the last position seen and for how many frames it held. */
type SettleProgress = {
  /** When this pass began, and when the whole scroll gives up. */
  readonly start: number
  readonly deadline: number
  readonly previous: number
  readonly stable: number
  readonly moved: boolean
}

/** True while no later scroll request has taken over the page. */
type IsLatest = () => boolean

// Polls once per frame instead of waiting for `scrollend`, which never fires when the page is
// already in place and fires early when a smooth scroll is interrupted. Settled means at the
// destination, or still for STABLE_FRAMES frames after moving (the page clamped or interrupted the
// scroll). A smooth scroll can take several frames to start, notably in a tab that was just
// brought to the front, so stillness before the first movement only counts after NO_START_MS.
// A scroll that a later request has taken over is done at once: the position is no longer its own.
const settle = async (
  scroller: Element,
  destination: number,
  progress: SettleProgress,
  isLatest: IsLatest
): Promise<void> => {
  const current = scrollTopOf(scroller)
  const now = performance.now()
  const moved = progress.moved || current !== progress.previous
  const stable = current === progress.previous ? progress.stable + 1 : 0
  if (
    Math.abs(current - destination) < 1 ||
    (moved && stable >= STABLE_FRAMES) ||
    (!moved && now - progress.start > NO_START_MS) ||
    now > progress.deadline ||
    !isLatest()
  ) {
    return
  }
  await nextFrame()
  await settle(scroller, destination, { ...progress, moved, previous: current, stable }, isLatest)
}

// One pass scrolls to where the target is now and waits for the page to settle. Layout can move
// under a scroll: lazy images and `content-visibility: auto` sections take their real size as
// they come near the viewport, a frame or two after they do. So once that has had time to happen
// the destination is measured again and the scroll corrected, at most MAX_CORRECTIONS times and
// never past the deadline. Corrections jump: a second animation would reveal as much new layout
// as the first. A pass that leaves the page where it was (a scroll-snap point, a page that fights
// the scroll) ends the attempts.
const scrollPass = async (
  scroller: Element,
  target: ScrollTarget,
  isLatest: IsLatest,
  deadline: number,
  corrections: number
): Promise<void> => {
  const destination = destinationIn(scroller, target)
  const from = scrollTopOf(scroller)
  if (Math.abs(from - destination) < 1) {
    return
  }
  const isFirst = corrections === MAX_CORRECTIONS
  scrollElementTo(scroller, {
    behavior: isFirst && !prefersReducedMotion() ? "smooth" : "instant",
    top: destination,
  })
  const progress = { deadline, moved: false, previous: from, stable: 0, start: performance.now() }
  await settle(scroller, destination, progress, isLatest)
  await nextFrame()
  await nextFrame()
  const hasMoved = scrollTopOf(scroller) !== from
  if (corrections > 0 && hasMoved && isLatest() && isLive(target) && performance.now() < deadline) {
    await scrollPass(scroller, target, isLatest, deadline, corrections - 1)
  }
}

const toViewportRect = (rect: DOMRect): ViewportRect => ({
  height: rect.height,
  left: rect.left,
  top: rect.top,
  width: rect.width,
})

// A target the page has since removed, replaced or hidden has no box: an element off the document
// or under `display: none`, a range whose text is gone.
const isLive = (target: ScrollTarget): boolean => {
  if (target instanceof Element) {
    return isConnected(target) && hasVisibleBox(target)
  }
  if (target.collapsed || target.getClientRects().length === 0) {
    return false
  }
  const node = target.startContainer
  let element = node instanceof Element ? node : parentElementOf(node)
  // Text in display:contents has a rectangle even though its wrapper has no box to check.
  while (element !== null) {
    if (hasVisibleBox(element)) {
      return true
    }
    const { display, visibility } = getComputedStyle(element)
    if (display !== "contents" || visibility !== "visible") {
      return false
    }
    element = parentElementOf(element)
  }
  return false
}

/**
 * Scrolls `target` near the top of its scroll container, below any sticky header, and resolves
 * with its viewport rectangle once the scroll has settled. When the container is itself inside a
 * scrolling page, the page is scrolled afterwards so the container is in view too. Resolves with
 * `undefined`, without scrolling, when the target is no longer on the page. Stops early, leaving
 * the page to the later request, once `isLatest` turns false.
 */
export const scrollToTarget = async (
  target: ScrollTarget,
  isLatest: IsLatest
): Promise<ViewportRect | undefined> => {
  if (!isLive(target)) {
    return undefined
  }
  const root = rootScroller()
  const deadline = performance.now() + SETTLE_TIMEOUT_MS
  const nearest = scrollContainerOf(target)
  const chain = [nearest]
  let outer = nearest
  while (outer !== root) {
    outer = scrollContainerOf(outer)
    chain.push(outer)
  }
  // Reveal clipped panes from the outside in. Their sticky headers can only be hit-tested
  // after the enclosing pane brings them on screen.
  const outside = (item: ScrollTarget, scroller: Element): boolean => {
    const { top } = targetRectOf(item)
    const bottom = scroller === root ? window.innerHeight : rectOf(scroller).bottom
    return top < topInset(scroller) || top >= bottom
  }
  let settled = Promise.resolve()
  const queueScroll = (scroller: Element, item: ScrollTarget, always: boolean): void => {
    settled = settled.then(() => {
      const canScroll = isLatest() && isLive(target) && performance.now() < deadline
      return canScroll && (always || outside(item, scroller))
        ? scrollPass(scroller, item, isLatest, deadline, MAX_CORRECTIONS)
        : undefined
    })
  }
  for (let index = chain.length - 1; index > 0; index -= 1) {
    const scroller = chain[index]
    const child = chain[index - 1]
    if (scroller !== undefined && child !== undefined) {
      queueScroll(scroller, child, false)
    }
  }
  for (const scroller of chain) {
    queueScroll(scroller, target, scroller === nearest)
  }
  await settled
  return isLive(target) ? toViewportRect(targetRectOf(target)) : undefined
}
