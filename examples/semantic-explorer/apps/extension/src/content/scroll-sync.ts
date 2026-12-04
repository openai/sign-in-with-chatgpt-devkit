/**
 * Reports which block sits at the top of the viewport while the user scrolls. Costs nothing while
 * off: the scroll listener exists only between start and stop.
 */
import { targetRectOf } from "./dom"
import { scrollContainerOf, topInset } from "./scroll"
import type { ScrollTarget } from "./walk"

/** Below the sticky header, a block whose top is within this many pixels counts as "at the top". */
const TOP_SLACK = 32
/** While scrolling, the line the blocks are measured against is found again this often. */
const THRESHOLD_MS = 500

/** Controls one page's scroll sync. */
export type ScrollSync = {
  /** Starts reporting, or refreshes the targets and threshold if already running. */
  readonly start: (targets: readonly ScrollTarget[], report: (index: number) => void) => void
  readonly stop: () => void
}

// A target that passed extraction has a size, so an all-zero rectangle means the page has since
// removed or hidden it.
const isGone = (rect: DOMRect): boolean =>
  rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.left === 0

// A grid or flex container can lay out later DOM siblings above earlier ones. Capture visual
// order when sync starts or the viewport resizes, keeping per-scroll reads logarithmic.
const visualOrder = (targets: readonly ScrollTarget[]) =>
  targets
    .map((target, position) => ({ index: position + 1, target, top: targetRectOf(target).top }))
    .toSorted((a, b) => a.top - b.top)

const blockAtTop = (ordered: ReturnType<typeof visualOrder>, threshold: number): number => {
  let low = 0
  let high = ordered.length - 1
  let found = 0
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    const target = ordered[middle]?.target
    const rect = target === undefined ? undefined : targetRectOf(target)
    if (rect === undefined || isGone(rect)) {
      return 0
    }
    if (rect.top <= threshold) {
      found = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return ordered[found]?.index ?? 0
}

// The line a block must reach to count as at the top: under any fixed or sticky bar, and no higher
// than the top of the container the blocks scroll in, which on app-style pages starts well below
// the viewport's top edge.
const topLine = (targets: readonly ScrollTarget[]): number => {
  const sample = targets[Math.floor(targets.length / 2)]
  const scroller = sample === undefined ? undefined : scrollContainerOf(sample)
  return (scroller === undefined ? 0 : topInset(scroller)) + TOP_SLACK
}

/** Creates the page's scroll sync, initially off. */
export const createScrollSync = (): ScrollSync => {
  let targets: readonly ScrollTarget[] = []
  let report: ((index: number) => void) | undefined
  let ordered: ReturnType<typeof visualOrder> = []
  let threshold = 0
  let thresholdAt = Number.NEGATIVE_INFINITY
  let lastIndex = 0
  let frame: number | undefined

  const measure = (): void => {
    frame = undefined
    const now = performance.now()
    // Bars come and go with the scroll position (a header that hides on the way down).
    if (now - thresholdAt > THRESHOLD_MS) {
      threshold = topLine(targets)
      thresholdAt = now
    }
    const index = blockAtTop(ordered, threshold)
    if (index !== 0 && index !== lastIndex) {
      lastIndex = index
      report?.(index)
    }
  }

  // Throttled to one measurement per animation frame however many scroll events arrive.
  const onScroll = (): void => {
    frame ??= requestAnimationFrame(measure)
  }

  const onResize = (): void => {
    ordered = visualOrder(targets)
    thresholdAt = Number.NEGATIVE_INFINITY
    onScroll()
  }

  const stop = (): void => {
    // Capture-phase listeners also hear inner scroll containers, which do not bubble scroll.
    EventTarget.prototype.removeEventListener.call(document, "scroll", onScroll, { capture: true })
    window.removeEventListener("resize", onResize)
    if (frame !== undefined) {
      cancelAnimationFrame(frame)
      frame = undefined
    }
    targets = []
    ordered = []
  }

  const start = (
    nextTargets: readonly ScrollTarget[],
    nextReport: (index: number) => void
  ): void => {
    stop()
    // A page without blocks has no block at the top to report.
    if (nextTargets.length === 0) {
      return
    }
    targets = nextTargets
    report = nextReport
    lastIndex = 0
    EventTarget.prototype.addEventListener.call(document, "scroll", onScroll, {
      capture: true,
      passive: true,
    })
    window.addEventListener("resize", onResize, { passive: true })
    onResize()
  }

  return { start, stop }
}
