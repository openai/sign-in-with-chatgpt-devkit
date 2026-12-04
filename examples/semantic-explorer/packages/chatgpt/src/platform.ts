/**
 * The `fetch` this package is given. It is always called as a bare function, never as a method,
 * so the platform's own `fetch` can be passed in directly.
 */
export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/**
 * Returns the current time in epoch milliseconds, like `Date.now`. Token expiry is stored as an
 * absolute time, so a monotonic clock will not do.
 */
export type Clock = () => number

/**
 * Runs `task` while holding the named exclusive lock, with the same contract as
 * `navigator.locks.request(name, task)`. Contexts that share a credential store must share a lock
 * that spans all of them; in an extension that is Web Locks:
 * `(name, task) => navigator.locks.request(name, task)`.
 */
export type Lock = <T>(name: string, task: () => Promise<T>) => Promise<T>

/**
 * Creates a lock that serializes tasks within one JavaScript context. It is enough for a single
 * process (the terminal tool, tests) and not enough for an extension, where the service worker and
 * the pages are separate contexts.
 */
export const createInProcessLock = (): Lock => {
  // Per name, a promise that settles when the most recently queued task has finished.
  const tails = new Map<string, Promise<null>>()

  return async (name, task) => {
    const previous = tails.get(name)
    const { promise: finished, resolve: finish } = Promise.withResolvers<null>()
    tails.set(name, finished)
    await previous
    try {
      return await task()
    } finally {
      if (tails.get(name) === finished) {
        tails.delete(name)
      }
      finish(null)
    }
  }
}
