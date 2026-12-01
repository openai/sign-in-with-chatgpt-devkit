/** When to run work relative to the browser's frames. Injected so tests can step it by hand. */
export type FrameScheduler = {
  /** Runs `task` once, right before the next paint. */
  readonly frame: (task: () => void) => void
  /**
   * Runs `task` in a task of its own. Called from inside a `frame` task, that is after the frame
   * has painted.
   */
  readonly macrotask: (task: () => void) => void
}

/** Collects items and applies them together, at most once per frame. */
export type FrameBatcher<T> = {
  readonly add: (item: T) => void
  /** Applies whatever is waiting now, without waiting for the frame. */
  readonly flush: () => void
}

/**
 * Creates a batcher. Stream deltas arrive at up to several hundred per second across parallel
 * requests, and applying each one to the store would render that often; batching them per frame
 * renders at most once per paint, which is all a reader can see anyway.
 */
export const createFrameBatcher = <T>(
  scheduler: FrameScheduler,
  apply: (items: readonly T[]) => void
): FrameBatcher<T> => {
  let waiting: T[] = []
  let scheduled = false

  const flush = (): void => {
    scheduled = false
    if (waiting.length === 0) {
      return
    }
    const items = waiting
    waiting = []
    apply(items)
  }

  return {
    add: (item) => {
      waiting.push(item)
      if (!scheduled) {
        scheduled = true
        scheduler.frame(flush)
      }
    },
    flush,
  }
}
