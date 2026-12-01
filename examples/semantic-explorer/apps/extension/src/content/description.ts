/** The longest description passed on. Meta descriptions run 150 to 160 characters by convention. */
export const MAX_DESCRIPTION_CHARS = 300

/**
 * Where a page describes itself, best first: its own description, then the one it gives for link
 * previews.
 */
export const DESCRIPTION_SOURCES = [
  'meta[name="description" i]',
  'meta[property="og:description" i]',
  'meta[name="og:description" i]',
  'meta[name="twitter:description" i]',
  'meta[property="twitter:description" i]',
]

const squash = (text: string): string => text.replaceAll(/\s+/gu, " ").trim()

// Cut at the last space that fits, so no word is broken.
const capped = (text: string): string => {
  if (text.length <= MAX_DESCRIPTION_CHARS) {
    return text
  }
  const cut = text.slice(0, MAX_DESCRIPTION_CHARS)
  const space = cut.lastIndexOf(" ")
  return `${(space > 0 ? cut.slice(0, space) : cut).replace(/[\s,;:.–—-]+$/u, "")}…`
}

/**
 * The first of `candidates` that says something: whitespace collapsed, cut to
 * `MAX_DESCRIPTION_CHARS`, and skipped when empty or when it only repeats the title. "" when none
 * does.
 */
export const pickDescription = (candidates: readonly (string | null)[], title: string): string => {
  const repeated = squash(title).toLowerCase()
  for (const candidate of candidates) {
    const text = squash(candidate ?? "")
    if (text !== "" && text.toLowerCase() !== repeated) {
      return capped(text)
    }
  }
  return ""
}
