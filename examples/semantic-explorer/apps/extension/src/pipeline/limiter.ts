/** Gives back a slot taken from a {@link Limiter}. Calling it twice does nothing the second time. */
export type Release = () => void

/** Bounds how many model requests are in flight at once. */
export type Limiter = {
  /**
   * Resolves with a release function once a slot is free, in the order asked, or with null when
   * `signal` aborts before that.
   */
  readonly acquire: (signal: AbortSignal) => Promise<Release | null>
  /** How many slots are taken right now. */
  readonly inFlight: () => number
  /** The most slots taken at once since the last {@link Limiter.resetPeak}. */
  readonly peak: () => number
  readonly resetPeak: () => void
}

/**
 * Creates a limiter with `limit` slots. One limiter is shared by outline and compact requests, so
 * the bound holds across both. `onPeak` is called whenever the peak changes.
 */
export const createLimiter = (limit: number, onPeak: (peak: number) => void): Limiter => {
  const waiting: ((release: Release) => void)[] = []
  let taken = 0
  let peak = 0

  const take = (): Release => {
    taken += 1
    if (taken > peak) {
      peak = taken
      onPeak(peak)
    }
    let released = false

    return () => {
      if (released) {
        return
      }
      released = true
      taken -= 1
      const next = waiting.shift()
      next?.(take())
    }
  }

  return {
    acquire: (signal) => {
      if (signal.aborted) {
        return Promise.resolve(null)
      }
      if (taken < limit) {
        return Promise.resolve(take())
      }
      const { promise, resolve } = Promise.withResolvers<Release | null>()
      const grant = (release: Release): void => {
        signal.removeEventListener("abort", cancel)
        resolve(release)
      }
      const cancel = (): void => {
        const position = waiting.indexOf(grant)
        if (position !== -1) {
          waiting.splice(position, 1)
          resolve(null)
        }
      }
      waiting.push(grant)
      signal.addEventListener("abort", cancel, { once: true })
      return promise
    },
    inFlight: () => taken,
    peak: () => peak,
    resetPeak: () => {
      peak = taken
      onPeak(peak)
    },
  }
}
