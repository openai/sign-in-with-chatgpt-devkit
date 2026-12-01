import { preferArxivHTML } from "./arxiv-url.ts"
import { singleLine } from "./block-line.ts"
import { MAX_UNDECIDED_CHARS, createLineFeed } from "./line-feed.ts"
import type { LineVerdict } from "./line-feed.ts"
import { createTextFlow } from "./text-flow.ts"
import type { TextFlow } from "./text-flow.ts"

/** Where an explore bullet's detail came from. */
export type ExploreLink = {
  /** The link's text as the model wrote it, or the site's host name when it wrote none. */
  readonly title: string
  /** An absolute http(s) URL, with tracking parameters removed. */
  readonly url: string
}

/** One bullet of an explore response: a detail from beyond the page and its source. */
export type ExploreBullet = {
  /** The bullet's text, without its source link. */
  readonly text: string
  /**
   * The bullet's source: the last link on its line. `undefined` when the line has no usable link,
   * which the prompt no longer asks for but a model may still write.
   */
  readonly link: ExploreLink | undefined
}

/**
 * What the explore stream reports, in the order a panel should apply it.
 *
 * - `open`: a bullet has started.
 * - `text`: more text for the open bullet. Append `delta` to what is already shown.
 * - `close`: the bullet is final, with its source link. It comes when the next bullet starts or
 *   the stream ends, because only then is the last link on the line known to be the last.
 *
 * `index` is the bullet's 0-based position in the response.
 */
export type ExploreEvent =
  | { readonly type: "open"; readonly index: number }
  | { readonly type: "text"; readonly index: number; readonly delta: string }
  | { readonly type: "close"; readonly index: number; readonly bullet: ExploreBullet }

/**
 * A place where the model's output broke the format and was fixed or left out.
 *
 * - `wrapped`: a line with no bullet marker followed a bullet and was appended to it.
 * - `skipped-line`: a line of text that was not a bullet was ignored: a preamble before the first
 *   bullet, or a remark after a blank line.
 * - `salvaged`: no line carried a bullet marker, so each line became a bullet when the stream ended.
 */
export type ExploreRepair = "wrapped" | "skipped-line" | "salvaged"

/** An incremental parser for one explore response. */
export type ExploreParser = {
  /** Feeds the next text delta, of any size, and returns what it revealed. */
  readonly push: (delta: string) => ExploreEvent[]
  /**
   * Ends a stream that ran to its end (`response.completed`) and returns the closing events. A
   * last line with no line ending is read as complete. Later calls and pushes return nothing.
   */
  readonly end: () => ExploreEvent[]
  /**
   * Ends a stream that was cut off: an error, a failed or incomplete response, a cancelled
   * request. A bullet that was being typed is closed with the text it has, and a link that was
   * still arriving is discarded. Returns the closing events, as `end` does.
   */
  readonly abort: () => ExploreEvent[]
  /** The bullets so far, the open one included with the text it has and no link yet. */
  readonly bullets: () => ExploreBullet[]
  /** Every repair made so far, in order. Empty when the model followed the format exactly. */
  readonly repairs: () => ExploreRepair[]
}

/** What a line's prefix tells: whether it opened with a bullet marker. */
type BulletStart = { readonly marked: boolean }

const SKIP = { as: "skip" } as const
const WHOLE = { as: "whole" } as const

// `- `, and what a drifting model writes instead: another bullet character or a list number.
const MARKER = /^(?:[-*•+–—]|\d{1,3}[.)])\s+/u

// A marker with nothing after it yet: the line cannot be judged until its first other character.
const MAYBE_MARKER = /^(?:[-*•+–—]|\d{1,3}[.)]?)\s*$/u

const HALF_FENCE = /^`{1,2}$/u

// Keys that only identify a click or a campaign, on whatever site they appear.
const TRACKING_PARAMETER =
  /^(?:utm_.+|fbclid|gclid|gbraid|wbraid|dclid|msclkid|yclid|twclid|ttclid|li_fat_id|mc_cid|mc_eid|mkt_tok|_hsenc|_hsmi|igshid)$/iu

// Keys that track only on the sites that add them: elsewhere a short name like `si` or `trk` can
// be what selects the document (`/view?si=42`), so it stays. Other unknown keys (`t`,
// `viewfullsite`) always stay, for the same reason.
const SITE_TRACKING_PARAMETERS: readonly {
  readonly name: RegExp
  readonly sites: readonly string[]
}[] = [
  { name: /^si$/iu, sites: ["youtube.com", "youtu.be", "open.spotify.com"] },
  { name: /^(?:trk|trkInfo)$/iu, sites: ["linkedin.com"] },
  { name: /^(?:ref_src|ref_url)$/iu, sites: ["twitter.com", "x.com"] },
]

const isOnSite = (host: string, site: string): boolean => host === site || host.endsWith(`.${site}`)

const isTracking = (name: string, host: string): boolean =>
  TRACKING_PARAMETER.test(name) ||
  SITE_TRACKING_PARAMETERS.some(
    (entry) => entry.name.test(name) && entry.sites.some((site) => isOnSite(host, site))
  )
// Characters that may follow a bullet's last link without being more text: `.` after a sentence,
// `)` after a citation.
const TRAILING = /^[\s.,;:!?)\]"'”’*_]+$/u

// Markdown emphasis around a link (`**[title](url)**`) is decoration, not text.
const EMPHASIS = /[*_]/gu

const BARE_URL = /^https?:\/\/\S+$/u
// What may end a sentence after a bare URL. A closing bracket counts only when it has no partner
// inside the URL, so `…/Mercury_(planet)` keeps its own.
const BARE_URL_TAIL = new Set(".,;:!?)]\"'”’")
const OPENERS = new Map([
  [")", "("],
  ["]", "["],
])

const countOf = (text: string, character: string): number => text.split(character).length - 1

/** A bare URL without the punctuation that ends the sentence around it. */
const trimBareTail = (raw: string): string => {
  let end = raw.length

  for (
    let last = raw.at(end - 1);
    last !== undefined && BARE_URL_TAIL.has(last);
    last = raw.at(end - 1)
  ) {
    const opener = OPENERS.get(last)
    const kept = raw.slice(0, end)

    if (opener !== undefined && countOf(kept, opener) >= countOf(kept, last)) {
      break
    }

    end -= 1
  }

  return raw.slice(0, end)
}

const MAX_TITLE_CHARS = 300
const MAX_URL_CHARS = 2000

/** Returns the URL as a link may carry it: absolute http(s), without tracking parameters. */
const cleanURL = (raw: string): string | undefined => {
  const trimmed = raw.trim()

  if (!URL.canParse(trimmed)) {
    return undefined
  }

  const url = new URL(trimmed)

  // A link with user information (`https://user:pass@host/`) carries credentials or disguises
  // its host, so it is not a source to offer.
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return undefined
  }

  // A copy of the names, since deleting while walking the live list would skip some.
  for (const name of new Set(url.searchParams.keys())) {
    if (isTracking(name, url.hostname)) {
      url.searchParams.delete(name)
    }
  }

  // Stripping can leave a bare `?` or a trailing `&`, and so can the model; neither is part of
  // the address. The rest of the query is kept exactly as written.
  url.search = url.search.replace(/&+$/u, "")

  // A text fragment (`#:~:text=`) points into a search snippet, not at the page.
  if (url.hash.startsWith("#:~:")) {
    url.hash = ""
  }

  return preferArxivHTML(url.href)
}

const linkFrom = (title: string, rawURL: string): ExploreLink | undefined => {
  const url = cleanURL(rawURL)

  if (url === undefined) {
    return undefined
  }

  // Emphasis inside a title (`[*Title* review](url)`) is markup, not part of the name.
  const named = singleLine(title.replaceAll("*", ""))

  return { title: named === "" ? new URL(url).hostname.replace(/^www\./u, "") : named, url }
}

/** What a bullet's scanner hands back when the bullet ends. */
type ScanEnd = { readonly link: ExploreLink | undefined; readonly text: string }

type LinkScanner = {
  /** Takes raw bullet text and returns the part of it that is visible text. */
  readonly take: (chunk: string) => string
  /** Ends the bullet. `complete` is false when the stream was cut off mid-bullet. */
  readonly finish: (complete: boolean) => ScanEnd
}

/**
 * Separates a bullet's text from its links as the bullet streams in, one character at a time so
 * that the result does not depend on chunking.
 *
 * A bullet keeps one link, the last on its line. A markdown link's title is held back while it
 * may be that last link, and given back as text if more words follow it, since then it was a link
 * inside the sentence. A citation in parentheses, `([site](url))`, is dropped from the text
 * wherever it stands, and a bare URL is taken as a link and not shown.
 */
const createLinkScanner = (): LinkScanner => {
  let mode:
    | "text"
    | "emphasis"
    | "title"
    | "after-title"
    | "url"
    | "group-open"
    | "group"
    | "bare" = "text"
  // Everything consumed since a link or group may have started, to give back if it was neither.
  let raw = ""
  let title = ""
  let url = ""
  let depth = 0
  let inGroup = false
  let groupLink: ExploreLink | undefined
  let link: ExploreLink | undefined
  // The title of the latest link while it may be the bullet's last, and what came after it.
  let withheld: string | undefined
  let after = ""
  let atWordStart = true

  const visible = (text: string): string => {
    if (withheld === undefined) {
      return text
    }

    if (TRAILING.test(text)) {
      after += text

      return ""
    }

    // More words follow the link, so it stood inside the sentence and its title is text.
    const restored = withheld + after.replaceAll(EMPHASIS, "") + text
    withheld = undefined
    after = ""

    return restored
  }

  const release = (): string => {
    const text = raw
    raw = ""
    mode = "text"
    inGroup = false
    groupLink = undefined

    return text === "" ? "" : visible(text)
  }

  const completeLink = (): string => {
    const found = linkFrom(title, url)

    if (inGroup) {
      groupLink = found ?? groupLink
      mode = "group"

      return ""
    }

    raw = ""
    mode = "text"

    if (!found) {
      // Not a link the bullet can carry (a relative or non-web URL): its title is plain text.
      return visible(title)
    }

    link = found
    withheld = title
    after = ""

    return ""
  }

  const closeGroup = (): string => {
    if (!groupLink) {
      return release()
    }

    link = groupLink
    withheld = undefined
    after = ""
    raw = ""
    mode = "text"
    inGroup = false
    groupLink = undefined

    return ""
  }

  const closeBare = (): string => {
    const candidate = trimBareTail(raw)
    const found = BARE_URL.test(candidate) ? linkFrom("", candidate) : undefined

    if (!found) {
      return release()
    }

    link = found
    withheld = undefined
    after = ""
    raw = ""
    mode = "text"

    return ""
  }

  const startTitle = (): void => {
    mode = "title"
    title = ""
    url = ""
  }

  const takeText = (character: string): string => {
    const startsWord = atWordStart
    atWordStart = character.trim() === ""

    if (character === "[") {
      raw = character
      startTitle()

      return ""
    }

    if (character === "(") {
      raw = character
      mode = "group-open"
      inGroup = true

      return ""
    }

    if (character === "*" || character === "_") {
      raw = character
      mode = "emphasis"

      return ""
    }

    if (character === "h" && startsWord) {
      raw = character
      mode = "bare"

      return ""
    }

    return visible(character)
  }

  const takeBare = (character: string): string => {
    if (character.trim() === "") {
      atWordStart = true

      return closeBare() + visible(character)
    }

    raw += character
    const stillURL = "https://".startsWith(raw) || "http://".startsWith(raw) || BARE_URL.test(raw)

    return stillURL && raw.length <= MAX_URL_CHARS ? "" : release()
  }

  const takeURL = (character: string): string => {
    raw += character

    if (character === "(") {
      depth += 1
    } else if (character === ")") {
      depth -= 1

      if (depth === 0) {
        return completeLink()
      }
    }

    url += character

    return url.length > MAX_URL_CHARS ? release() : ""
  }

  const takeLinked = (character: string): string => {
    raw += character

    if (mode === "title") {
      if (character === "]") {
        mode = "after-title"
      } else {
        title += character
      }

      return title.length > MAX_TITLE_CHARS ? release() : ""
    }

    if (mode === "after-title") {
      if (character !== "(") {
        return release()
      }

      mode = "url"
      depth = 1

      return ""
    }

    // Inside a parenthesized citation, around its links.
    if (character === "[") {
      startTitle()

      return ""
    }

    if (character === ")") {
      return closeGroup()
    }

    const between = mode === "group" && (character === "," || character === ";")

    return character.trim() === "" || between ? "" : release()
  }

  // Emphasis marks are held until what they open is known: a link, which sheds them, or words.
  const takeEmphasis = (character: string): string => {
    if (character === "*" || character === "_") {
      raw += character

      return ""
    }

    if (character === "[") {
      raw = character
      startTitle()

      return ""
    }

    return release() + takeText(character)
  }

  const takeOne = (character: string): string => {
    if (mode === "text") {
      return takeText(character)
    }

    if (mode === "emphasis") {
      return takeEmphasis(character)
    }

    if (mode === "bare") {
      return takeBare(character)
    }

    return mode === "url" ? takeURL(character) : takeLinked(character)
  }

  return {
    finish: (complete) => {
      let text = ""

      if (mode === "bare") {
        text = complete ? closeBare() : ""
      } else if (mode === "url" && complete && !inGroup) {
        // The line ended inside `[title](url`: the closing parenthesis is all that is missing.
        text = completeLink()
      } else if (inGroup && groupLink) {
        text = closeGroup()
      } else if (mode !== "text" && mode !== "url" && complete) {
        text = release()
      }

      return { link, text }
    },
    take: (chunk) => {
      let out = ""

      for (const character of chunk) {
        out += takeOne(character)
      }

      return out
    },
  }
}

type OpenBullet = {
  readonly scanner: LinkScanner
  readonly flow: TextFlow
  text: string
}

const textVerdict = (prefix: string): LineVerdict<BulletStart> => {
  const marker = MARKER.exec(prefix)

  return marker
    ? { as: "text", from: marker[0].length, start: { marked: true } }
    : { as: "text", from: 0, start: { marked: false } }
}

const classify = (prefix: string): LineVerdict<BulletStart> | undefined => {
  if (HALF_FENCE.test(prefix) || MAYBE_MARKER.test(prefix)) {
    // A marker padded past the undecided limit is held whole, so its bullet is not lost to it.
    return prefix.length >= MAX_UNDECIDED_CHARS ? WHOLE : undefined
  }

  // The prompt asks for no headings and no fences, so a line that opens with one is not a bullet.
  return prefix.startsWith("```") || prefix.startsWith("#") ? SKIP : textVerdict(prefix)
}

const settle = (line: string): LineVerdict<BulletStart> => {
  if (line.trim() === "") {
    return WHOLE
  }

  return HALF_FENCE.test(line) || MAYBE_MARKER.test(line) ? SKIP : textVerdict(line)
}

/**
 * Creates an incremental parser for the explore format, one bullet per line, each ending with a
 * markdown link to its source:
 *
 * ```
 * - A detail from beyond the page. [Source title](https://example.org/path)
 * ```
 *
 * Whatever the model writes, a bullet's text never contains its source link, and a link is only
 * ever an absolute http(s) URL. The parser does not check that the URL came from a search result:
 * a caller that has the response's citation annotations can.
 */
export const createExploreParser = (): ExploreParser => createBulletParser("wrap")

/**
 * What a line without a bullet marker is.
 *
 * - `wrap`: the explore rule. Directly under a bullet it continues that bullet; before the first
 *   bullet it is held, as a preamble if a bullet follows or as a bullet if none ever does.
 * - `bullet`: every line is a bullet of its own, at once. For a format where each line must carry
 *   a link, so a preamble or a remark is dropped by its caller as a line without one.
 */
export type UnmarkedLine = "wrap" | "bullet"

/**
 * Creates the parser for one bullet per line with a trailing link, the explore format, deciding
 * lines without a marker as `unmarked` says. `createExploreParser` is this with `"wrap"`.
 */
export const createBulletParser = (unmarked: UnmarkedLine): ExploreParser => {
  const closed: ExploreBullet[] = []
  const repairs: ExploreRepair[] = []
  // Lines without a marker that arrived before any bullet: a preamble if bullets follow, the
  // whole response if the model never wrote a marker.
  const held: string[] = []
  let events: ExploreEvent[] = []
  let open: OpenBullet | undefined
  let holding = false
  let takingLine = false
  let blankSince = false
  let ended = false

  const appendText = (bullet: OpenBullet, visibleText: string): void => {
    const delta = bullet.flow.take(visibleText)

    if (delta === "") {
      return
    }

    bullet.text += delta
    const last = events.at(-1)

    if (last?.type === "text" && last.index === closed.length) {
      events[events.length - 1] = { ...last, delta: last.delta + delta }
    } else {
      events.push({ delta, index: closed.length, type: "text" })
    }
  }

  const openBullet = (): OpenBullet => {
    const bullet = { flow: createTextFlow(), scanner: createLinkScanner(), text: "" }
    open = bullet
    events.push({ index: closed.length, type: "open" })

    return bullet
  }

  const closeBullet = (bullet: OpenBullet, complete: boolean): void => {
    const { link, text } = bullet.scanner.finish(complete)
    appendText(bullet, text)

    const final: ExploreBullet = { link, text: bullet.text }
    events.push({ bullet: final, index: closed.length, type: "close" })
    closed.push(final)
    open = undefined
  }

  const beginLine = ({ marked }: BulletStart): void => {
    takingLine = marked || unmarked === "bullet" || (open !== undefined && !blankSince)

    if (marked || unmarked === "bullet") {
      if (open) {
        closeBullet(open, true)
      }

      while (held.length > 0) {
        held.pop()
        repairs.push("skipped-line")
      }

      openBullet()
    } else if (open && takingLine) {
      // A line with no marker directly under a bullet is that bullet wrapping.
      repairs.push("wrapped")
      appendText(open, open.scanner.take(" "))
    } else if (!open && closed.length === 0) {
      holding = true
      held.push("")
    } else {
      repairs.push("skipped-line")
    }

    blankSince = false
  }

  const takeText = (chunk: string): void => {
    if (holding) {
      held[held.length - 1] += chunk
    } else if (open && takingLine) {
      appendText(open, open.scanner.take(chunk))
    }
  }

  const finishLine = (): void => {
    holding = false
    takingLine = false
  }

  const feed = createLineFeed<BulletStart>({
    begin: beginLine,
    classify,
    finish: finishLine,
    settle,
    text: takeText,
    whole: (line) => {
      // After a blank line, a line with no marker is not a wrap.
      if (line.trim() === "") {
        blankSince = true
        return
      }

      const verdict = settle(line)

      if (verdict.as === "text") {
        beginLine(verdict.start)
        takeText(line.slice(verdict.from))
        finishLine()
      }
    },
  })

  // A response with no bullet markers is still a list of findings, one per line. The last line is
  // complete only when it ended; a stream cut off inside it loses that line's unfinished link.
  const salvage = (lastEnded: boolean): void => {
    const lines = held.filter((line) => line.trim() !== "")

    if (lines.length === 0) {
      return
    }

    repairs.push("salvaged")

    for (const [position, line] of lines.entries()) {
      const bullet = openBullet()
      appendText(bullet, bullet.scanner.take(line))
      closeBullet(bullet, lastEnded || position < lines.length - 1)
    }
  }

  const finish = (endFeed: () => void, complete: boolean): ExploreEvent[] => {
    if (ended) {
      return []
    }

    // A held line still in progress ends only if the stream ran to its end.
    const lastEnded = complete || !holding
    endFeed()
    ended = true

    if (open) {
      closeBullet(open, complete)
    } else if (closed.length === 0) {
      salvage(lastEnded)
    }

    const batch = events
    events = []

    return batch
  }

  return {
    abort: () => finish(feed.abort, false),
    bullets: () => (open ? [...closed, { link: undefined, text: open.text }] : [...closed]),
    end: () => finish(feed.end, true),
    push: (delta) => {
      if (ended) {
        return []
      }

      feed.push(delta)
      const batch = events
      events = []

      return batch
    },
    repairs: () => [...repairs],
  }
}
