/**
 * A lint for tuning the prompts, not part of the product path: it scans a generated heading, gist
 * or point for wording that describes the source in place of stating its substance.
 *
 * A hit is a warning to read, not a verdict. Container words are sometimes the literal subject
 * ("updates modules without reloading the page", "the `link` element"), and a few of the verbs
 * are also plain nouns. What the lint is for is the rate: how many lines in a run draw a hit, and
 * whether a prompt change moved it.
 */

/** What kind of wording a hit is. */
export type WordingHitKind = "container" | "reporting-verb"

/** One suspect word in a line. */
export type WordingHit = {
  readonly kind: WordingHitKind
  /** The word as it stands in the line. */
  readonly word: string
}

// The medium or container the content came in. Matched after a determiner, since "the page" or
// "this chart" is how a line that describes its source is written; a bare "pages" is a subject.
const CONTAINER =
  /\b(?:the|this|that|these|those|an?|its)\s+(?:(?:quoted|attached|linked|following|above|below|first|second|last|next)\s+)?(?<word>images?|photos?|pictures?|videos?|gifs?|diagrams?|charts?|graphs?|figures?|illustrations?|threads?|repl(?:y|ies)|posts?|tweets?|articles?|blogs?|papers?|pages?|pieces?|essays?|documents?|texts?|passages?|sections?|paragraphs?|chapters?|links?|authors?|writers?|readers?)\b(?!-)/giu

// Media that are a container wherever they are named, determiner or not.
const MEDIUM = /\b(?<word>screenshots?|tweets?|gifs?|infographics?)\b/giu

// Verbs that report on a source instead of stating what it says, in the third person singular a
// description of a source is written in ("the article argues"); "observations show" is a finding.
// "Details", "notes" and "reports" are nouns as often as verbs, so they count only where an
// object follows.
const REPORTING_VERB =
  /\b(?<word>shows|shares|outlines|walks through|showcases|argues|explains|describes|illustrates|introduces|discusses|covers|presents|highlights|examines|explores|recommends|calls out|is framed as|says|(?:details|notes|reports)(?=\s+(?:an?|the|that|how|why|what|its)\b))\b/giu

const hitsOf = (line: string, pattern: RegExp, kind: WordingHitKind): WordingHit[] => {
  const hits: WordingHit[] = []

  for (const match of line.matchAll(pattern)) {
    const word = match.groups?.word

    if (word !== undefined) {
      hits.push({ kind, word })
    }
  }

  return hits
}

/**
 * Finds the container words and reporting verbs in one generated line. An empty result means the
 * line has none of the wording the user's outline guide rules out; a non-empty one means read it.
 */
export const lintWording = (line: string): WordingHit[] => [
  ...hitsOf(line, MEDIUM, "container"),
  ...hitsOf(line, CONTAINER, "container"),
  ...hitsOf(line, REPORTING_VERB, "reporting-verb"),
]

/** How many of a run's lines drew at least one hit, and which. */
export type WordingReport = {
  readonly lines: number
  readonly flagged: number
  /** The flagged lines with their hits, in the order given. */
  readonly hits: readonly { readonly line: string; readonly hits: readonly WordingHit[] }[]
}

/** Lints a run of generated lines and reports the share that drew a hit. */
export const lintLines = (lines: readonly string[]): WordingReport => {
  const hits = lines.flatMap((line) => {
    const found = lintWording(line)

    return found.length === 0 ? [] : [{ hits: found, line }]
  })

  return { flagged: hits.length, hits, lines: lines.length }
}
