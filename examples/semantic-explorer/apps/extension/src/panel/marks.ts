/** The performance marks the panel leaves for tests and the benchmark. */
export type MarkName =
  | "osz:run-start"
  | "osz:extracted"
  | "osz:cache-hit"
  | "osz:cache-miss"
  | "osz:request-sent"
  | "osz:first-delta"
  | "osz:first-row-chunk"
  | "osz:first-row-painted"
  | "osz:first-gist-painted"
  | "osz:headings-complete"
  | "osz:outline-complete"
  | "osz:outline-painted"
  | "osz:compact-request"
  | "osz:compact-first-painted"
  | "osz:compact-complete"
  | "osz:explore-request"
  | "osz:explore-first-painted"
  | "osz:explore-complete"
  | "osz:related-request"
  | "osz:related-first-painted"
  | "osz:related-complete"

const MARK_NAMES: readonly MarkName[] = [
  "osz:run-start",
  "osz:extracted",
  "osz:cache-hit",
  "osz:cache-miss",
  "osz:request-sent",
  "osz:first-delta",
  "osz:first-row-chunk",
  "osz:first-row-painted",
  "osz:first-gist-painted",
  "osz:headings-complete",
  "osz:outline-complete",
  "osz:outline-painted",
  "osz:compact-request",
  "osz:compact-first-painted",
  "osz:compact-complete",
  "osz:explore-request",
  "osz:explore-first-painted",
  "osz:explore-complete",
  "osz:related-request",
  "osz:related-first-painted",
  "osz:related-complete",
]

/** What a mark says besides when: a window or movement number, a count, a flag. */
export type MarkFacts = { readonly [fact: string]: number | boolean | string }

/** Leaves marks. Injected so the pipeline's tests can record them instead. */
export type Marks = {
  /**
   * Leaves a mark. `at` is a reading of the monotonic clock for a moment that has already passed;
   * leave it out to mark now. The mark's detail carries `facts` plus `at` in epoch milliseconds.
   */
  readonly mark: (name: MarkName, facts?: MarkFacts, at?: number) => void
  /** Removes every mark this module leaves, when a new run starts. */
  readonly clear: () => void
}

/** Creates the marks writer over the page's `performance`. */
export const createMarks = (performance: Performance): Marks => ({
  clear: () => {
    for (const name of MARK_NAMES) {
      performance.clearMarks(name)
    }
  },
  mark: (name, facts = {}, at = performance.now()) => {
    performance.mark(name, {
      detail: { ...facts, at: performance.timeOrigin + at },
      startTime: at,
    })
  },
})
