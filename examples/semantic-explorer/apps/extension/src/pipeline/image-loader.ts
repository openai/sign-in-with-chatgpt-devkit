import type { InputImage } from "@semantic-explorer/outline/block-line"

/**
 * Loads the images of one request as data URLs, in order, or resolves null when any of them could
 * not be loaded in time. All or nothing, because the request's text numbers its images.
 */
export type ImageSource = (
  images: readonly InputImage[],
  signal: AbortSignal
) => Promise<readonly string[] | null>

/** Where an image's pixels can come from. Injected so tests can script them. */
export type ImageLoaderDeps = {
  /** Fetches an image's bytes from its URL. Throws when it cannot. */
  readonly fetchImage: (src: string, signal: AbortSignal) => Promise<Blob>
  /** Downscales and re-encodes fetched bytes as a JPEG data URL. Throws when it cannot. */
  readonly decode: (blob: Blob) => Promise<string>
  /** Asks the page for image block `index` as it already has it, or null when it cannot. */
  readonly fromPage: (index: number) => Promise<string | null>
  /** How long a request waits for its images before it goes without them. */
  readonly deadlineMs: number
  /** Ends every load, when the session ends. */
  readonly signal: AbortSignal
}

/** How long a request waits for its images. The first outline request is never held longer. */
export const IMAGE_DEADLINE_MS = 1500

/** The longest data URL sent, in characters: anything larger is left out. */
export const MAX_IMAGE_CHARS = 1_500_000

const usable = (dataURL: string | null): string | null =>
  dataURL !== null && dataURL.length <= MAX_IMAGE_CHARS ? dataURL : null

const isLoaded = (urls: readonly (string | null)[]): urls is readonly string[] =>
  urls.every((url) => url !== null)

/**
 * Creates the image loader for one page session. Each image block is loaded at most once per
 * session, whichever requests ask for it: first by fetching its `src` from the panel, which has
 * host access to every http(s) origin, and when that fails from the page, which can hand over an
 * image it already shows but whose pixels a cross-origin canvas may not read.
 *
 * A load has the deadline too, from when it starts: past it, or when the session ends, its fetch
 * is aborted and nothing is decoded, and it is forgotten so that a later request can try again.
 */
export const createImageLoader = (deps: ImageLoaderDeps): ImageSource => {
  const { decode, deadlineMs, fetchImage, fromPage, signal } = deps
  const loads = new Map<number, Promise<string | null>>()

  const fetched = async (src: string, loadSignal: AbortSignal): Promise<string | null> => {
    try {
      const blob = await fetchImage(src, loadSignal)
      return loadSignal.aborted ? null : usable(await decode(blob))
    } catch {
      return null
    }
  }

  const fromPageOrNull = async (index: number): Promise<string | null> => {
    try {
      return usable(await fromPage(index))
    } catch {
      return null
    }
  }

  const loadOne = async ({ index, src }: InputImage): Promise<string | null> => {
    const timeUp = new AbortController()
    const timer = setTimeout(() => timeUp.abort(), deadlineMs)
    const loadSignal = AbortSignal.any([signal, timeUp.signal])
    try {
      const url =
        (await fetched(src, loadSignal)) ??
        (loadSignal.aborted ? null : await fromPageOrNull(index))
      if (loadSignal.aborted) {
        loads.delete(index)
        return null
      }
      return url
    } finally {
      clearTimeout(timer)
    }
  }

  const load = (image: InputImage): Promise<string | null> => {
    const known = loads.get(image.index)
    if (known !== undefined) {
      return known
    }
    const loading = loadOne(image)
    loads.set(image.index, loading)
    return loading
  }

  return async (images, requestSignal) => {
    const { promise: late, resolve } = Promise.withResolvers<null>()
    const timer = setTimeout(() => resolve(null), deadlineMs)
    const stop = (): void => resolve(null)
    requestSignal.addEventListener("abort", stop, { once: true })
    try {
      const urls = await Promise.race([Promise.all(images.map(load)), late])
      return urls !== null && isLoaded(urls) ? urls : null
    } finally {
      clearTimeout(timer)
      requestSignal.removeEventListener("abort", stop)
    }
  }
}
