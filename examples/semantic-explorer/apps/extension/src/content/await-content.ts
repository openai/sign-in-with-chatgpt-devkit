/**
 * Waits inside the page for its content to arrive: a bot check to pass in place, or an app shell
 * to render its text. The panel asks for this only for an outline a click is owed to, so the
 * observer runs only then, and only until the content is there or the panel's deadline passes.
 * A check that passes by loading a new document ends this script with it; the panel picks the
 * new document up from its navigation events.
 */
import type { ExtractResponse } from "../messages"
import { checkVisibility, queryAll, readyStateOf, rootOf } from "./dom"

/**
 * How long after the last change the page is looked at again. Rendering comes in bursts; looking
 * once a burst is over costs one extraction instead of one per mutation.
 */
const SETTLE_MS = 400
/** A page that never stops changing (a ticker, an animation) is still looked at this often. */
const CHECK_EVERY_MS = 2000
/**
 * How long a loaded page with little text must go without changing to count as all there is.
 * Long enough to span the gap between a framework's first paint and its data arriving, short
 * enough that a page that is just short is not held up noticeably.
 */
export const QUIET_MS = 1500

/**
 * What a page shows while it fetches what it will render: a busy region, a progress bar, a spinner
 * or skeleton. A shell showing one is not finished however quiet it is (its data can take seconds
 * to arrive), so it is waited on until the panel's deadline instead.
 */
const LOADING =
  '[aria-busy="true"], [role="progressbar"], [class*="spinner" i], [class*="skeleton" i], [class*="loading" i]'

// Only an indicator the reader can see counts: sites keep hidden spinners around for later.
const showsLoading = (doc: Document): boolean => {
  // lib.dom types the root element as always present, but a page can remove it.
  const root: HTMLElement | null = rootOf(doc)
  return (
    root !== null &&
    [...queryAll(root, LOADING)].some((element) =>
      checkVisibility(element, { visibilityProperty: true })
    )
  )
}

/** One wait at a time; a new one answers the one before it with the page as it is. */
export type ContentWaiter = {
  /**
   * Resolves with an extraction of the page once its content is there (`readiness` "ready"), once
   * it has stopped changing with little text (`thin`), or after `waitMs` whatever it shows.
   */
  readonly wait: (waitMs: number) => Promise<ExtractResponse>
}

/** Creates the page's waiter. `extract` reads the page as `content/extract` does. */
export const createContentWaiter = (
  doc: Document,
  extract: () => ExtractResponse
): ContentWaiter => {
  let endEarly: (() => void) | undefined

  const wait = (waitMs: number): Promise<ExtractResponse> => {
    endEarly?.()
    const { promise, reject, resolve } = Promise.withResolvers<ExtractResponse>()
    let lastChange = performance.now()
    let lastLook = Number.NEGATIVE_INFINITY
    let timer: ReturnType<typeof setTimeout> | undefined

    const stop = (): void => {
      observer.disconnect()
      clearTimeout(timer)
      clearTimeout(deadline)
      endEarly = undefined
    }

    // Everything here runs in timers, where a throw would leave the request unanswered for good.
    // Extraction runs on pages nobody has tested it against, so a throw ends the wait as a failure.
    const guarded = (work: () => void) => (): void => {
      try {
        work()
      } catch (error) {
        stop()
        reject(error)
      }
    }

    const finish = (reply: ExtractResponse): void => {
      stop()
      resolve(reply)
    }

    const lookIn = (ms: number): void => {
      clearTimeout(timer)
      timer = setTimeout(look, ms)
    }

    const look = guarded(() => {
      lastLook = performance.now()
      const reply = extract()
      if (reply.readiness === "ready") {
        finish(reply)
        return
      }
      // Only a change can end a check, or a shell's spinner.
      if (reply.readiness !== "thin" || showsLoading(doc)) {
        return
      }
      if (lastLook - lastChange >= QUIET_MS && readyStateOf(doc) === "complete") {
        finish(reply)
      } else {
        lookIn(Math.max(SETTLE_MS, lastChange + QUIET_MS - lastLook))
      }
    })

    // The document, not the body: a check that passes in place may replace the whole tree.
    const observer = new MutationObserver(() => {
      lastChange = performance.now()
      lookIn(lastChange - lastLook >= CHECK_EVERY_MS ? 0 : SETTLE_MS)
    })
    observer.observe(doc, { characterData: true, childList: true, subtree: true })
    const answerNow = guarded(() => finish(extract()))
    const deadline = setTimeout(answerNow, waitMs)
    endEarly = answerNow
    lookIn(0)
    return promise
  }

  return { wait }
}
