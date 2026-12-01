const LEADING = /^[\s,]+/u
const SPACE = /\s/u
const TRAILING_COMMAS = /,+$/u

/**
 * The URL of the first candidate in a `srcset`, as the HTML parser reads it: separators are
 * skipped, the URL runs to the next whitespace (commas inside it are part of it, as in
 * `/resize,w_600/a.jpg` or a `data:` URL), and commas at its end close the candidate.
 */
export const firstSrcsetURL = (srcset: string): string => {
  const [url = ""] = srcset.replace(LEADING, "").split(SPACE)
  return url.replace(TRAILING_COMMAS, "")
}
