import type { FrameScheduler } from "../pipeline/frame-batcher"

/**
 * How long a frame task waits for an animation frame before running anyway. A hidden document
 * gets no animation frames (the panel opened as a background tab, a covered window), and the
 * outline must keep filling in there too.
 */
const HIDDEN_FRAME_MS = 100

type FrameClock = {
  readonly requestAnimationFrame: (task: () => void) => number
  readonly cancelAnimationFrame: (id: number) => void
  readonly setTimeout: (task: () => void, delay: number) => number
  readonly clearTimeout: (id: number) => void
}

/** The page's frame scheduler: animation frames, with a timer for when there are none. */
export const createBrowserScheduler = (clock: FrameClock): FrameScheduler => ({
  frame: (task) => {
    const frame = clock.requestAnimationFrame(() => {
      clock.clearTimeout(timer)
      task()
    })
    const timer = clock.setTimeout(() => {
      clock.cancelAnimationFrame(frame)
      task()
    }, HIDDEN_FRAME_MS)
  },
  macrotask: (task) => {
    clock.setTimeout(task, 0)
  },
})
