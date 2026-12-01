import { describe, expect, test } from "bun:test"

import { createExploreParser } from "./explore-parser.ts"
import type { ExploreBullet, ExploreEvent, ExploreRepair } from "./explore-parser.ts"
import { chunkBySeed, chunkings, createRandom } from "./seeded-chunks.ts"

type Run = {
  readonly bullets: ExploreBullet[]
  readonly events: ExploreEvent[]
  readonly repairs: ExploreRepair[]
}

/** The rows a panel would hold after applying the events so far. */
const applyEvents = (rows: ExploreBullet[], events: readonly ExploreEvent[]): void => {
  for (const event of events) {
    if (event.type === "open") {
      rows[event.index] = { link: undefined, text: "" }
    } else if (event.type === "close") {
      rows[event.index] = event.bullet
    } else {
      const row = rows[event.index]

      if (row) {
        rows[event.index] = { ...row, text: row.text + event.delta }
      }
    }
  }
}

const HTTP = /^https?:\/\/[^\s]+$/u

/**
 * Feeds chunks to a fresh parser and checks, after every single one, that what the parser holds
 * and what a panel would have built from the events are the same, and that the result keeps the
 * parser's promises: text without markdown links, links that are http(s) URLs.
 */
const run = (chunks: readonly string[]): Run => {
  const parser = createExploreParser()
  const rows: ExploreBullet[] = []
  const events: ExploreEvent[] = []

  const step = (batch: ExploreEvent[]): void => {
    events.push(...batch)
    applyEvents(rows, batch)
    expect(rows).toEqual(parser.bullets())
  }

  for (const chunk of chunks) {
    step(parser.push(chunk))
  }

  step(parser.end())

  for (const bullet of parser.bullets()) {
    expect(bullet.text).toBe(bullet.text.trim())

    if (bullet.link) {
      expect(bullet.link.url).toMatch(HTTP)
      expect(bullet.link.title).not.toBe("")
    }
  }

  return { bullets: parser.bullets(), events, repairs: parser.repairs() }
}

/** Runs one output whole and at many chunkings, and requires them all to agree. */
const parsed = (output: string, seeds = 30): Run => {
  const whole = run([output])

  for (const chunks of chunkings(output, seeds)) {
    const result = run(chunks)

    expect(result.bullets).toEqual(whole.bullets)
    expect(result.repairs).toEqual(whole.repairs)
  }

  return whole
}

const textDeltas = (events: readonly ExploreEvent[], index: number): string =>
  events
    .flatMap((event) => (event.type === "text" && event.index === index ? [event.delta] : []))
    .join("")

const WELL_FORMED = `- Lasker's 1895 lectures taught the endgame before the opening. [Common Sense in Chess](https://example.org/lasker-common-sense)
- Elo gains from tactics drills flatten after about 200 hours (Gobet, 2007). [How chess skill is acquired](https://example.org/chess-skill-study?page=2)
- Capablanca held that the endgame shows each piece's real value. [Chess Fundamentals](https://example.org/wiki/Chess_Fundamentals_(book))
`

const EXPECTED: ExploreBullet[] = [
  {
    link: { title: "Common Sense in Chess", url: "https://example.org/lasker-common-sense" },
    text: "Lasker's 1895 lectures taught the endgame before the opening.",
  },
  {
    link: {
      title: "How chess skill is acquired",
      url: "https://example.org/chess-skill-study?page=2",
    },
    text: "Elo gains from tactics drills flatten after about 200 hours (Gobet, 2007).",
  },
  {
    link: {
      title: "Chess Fundamentals",
      url: "https://example.org/wiki/Chess_Fundamentals_(book)",
    },
    text: "Capablanca held that the endgame shows each piece's real value.",
  },
]

describe("well-formed output", () => {
  test("parses bullets and their trailing links, with no repairs", () => {
    const result = run([WELL_FORMED])

    expect(result.bullets).toEqual(EXPECTED)
    expect(result.repairs).toEqual([])
  })

  test("gives the same result however the stream is chunked", () => {
    for (const chunks of chunkings(WELL_FORMED)) {
      const result = run(chunks)

      expect(result.bullets).toEqual(EXPECTED)
      expect(result.repairs).toEqual([])

      for (const [index, bullet] of result.bullets.entries()) {
        expect(textDeltas(result.events, index)).toBe(bullet.text)
      }
    }
  })

  test("opens a bullet at its marker, types its text and closes it when the next one starts", () => {
    const parser = createExploreParser()

    expect(parser.push("- Lasker taught ")).toEqual([
      { index: 0, type: "open" },
      { delta: "Lasker taught", index: 0, type: "text" },
    ])
    expect(parser.push("endgames first. [Common Sense")).toEqual([
      { delta: " endgames first.", index: 0, type: "text" },
    ])
    expect(parser.push(" in Chess](https://example.org/lasker)\n")).toEqual([])
    expect(parser.push("- Next")).toEqual([
      {
        bullet: {
          link: { title: "Common Sense in Chess", url: "https://example.org/lasker" },
          text: "Lasker taught endgames first.",
        },
        index: 0,
        type: "close",
      },
      { index: 1, type: "open" },
      { delta: "Next", index: 1, type: "text" },
    ])
  })

  test("returns nothing once ended", () => {
    const parser = createExploreParser()
    parser.push(WELL_FORMED)
    parser.end()

    expect(parser.end()).toEqual([])
    expect(parser.abort()).toEqual([])
    expect(parser.push("- More. [x](https://example.org)\n")).toEqual([])
    expect(parser.bullets()).toEqual(EXPECTED)
  })
})

const FIRST: ExploreBullet = {
  link: { title: "Common Sense in Chess", url: "https://example.org/lasker" },
  text: "Lasker taught endgames first.",
}

const ONE: ExploreBullet[] = [FIRST]

const LINK = "[Common Sense in Chess](https://example.org/lasker)"

const DRIFT = {
  "a bold link": `- Lasker taught endgames first. **${LINK}**\n`,
  "a code fence around the list": `\`\`\`\n- Lasker taught endgames first. ${LINK}\n\`\`\`\n`,
  "a full stop after the link": `- Lasker taught endgames first. ${LINK}.\n`,
  "a heading and a preamble before the list": `## Related reading\nHere is what I found:\n\n- Lasker taught endgames first. ${LINK}\n`,
  "a link that is missing its closing parenthesis": `- Lasker taught endgames first. [Common Sense in Chess](https://example.org/lasker`,
  "a numbered list": `1. Lasker taught endgames first. ${LINK}\n`,
  "a remark after a blank line": `- Lasker taught endgames first. ${LINK}\n\nLet me know if you want more.\n`,
  "a search citation before the link": `- Lasker taught endgames first. ([chessbase.com](https://chessbase.com/post/lasker?utm_source=openai)) ${LINK}\n`,
  "a search citation with two sources before the link": `- Lasker taught endgames first. ([a.org](https://a.org/x), [b.org](https://b.org/y)) ${LINK}\n`,
  "a source in parentheses": `- Lasker taught endgames first. (${LINK})\n`,
  "a star for a marker": `* Lasker taught endgames first. ${LINK}\n`,
  "a typographic bullet": `• Lasker taught endgames first. ${LINK}\n`,
  "blank lines between bullets": `\n- Lasker taught endgames first. ${LINK}\n\n`,
  "indented bullets": `   - Lasker taught endgames first. ${LINK}\n`,
  "no final newline": `- Lasker taught endgames first. ${LINK}`,
  "tracking parameters on the link": `- Lasker taught endgames first. [Common Sense in Chess](https://example.org/lasker?utm_source=chatgpt.com&utm_medium=referral&fbclid=abc)\n`,
  "windows line endings": `- Lasker taught endgames first. ${LINK}\r\n`,
}

describe("format drift", () => {
  for (const [name, output] of Object.entries(DRIFT)) {
    test(`reads ${name}`, () => {
      expect(parsed(output).bullets).toEqual(ONE)
    })
  }

  test("joins a bullet that wraps onto a second line", () => {
    const result = parsed(`- Lasker taught\nendgames first. ${LINK}\n- Next. ${LINK}\n`)

    expect(result.bullets).toEqual([...ONE, { ...FIRST, text: "Next." }])
    expect(result.repairs).toEqual(["wrapped"])
  })

  test("keeps a bullet per line when no line has a marker", () => {
    const result = parsed(`Lasker taught endgames first. ${LINK}\nNext. ${LINK}\n`)

    expect(result.bullets).toEqual([...ONE, { ...FIRST, text: "Next." }])
    expect(result.repairs).toEqual(["salvaged"])
  })

  test("is empty when the model writes nothing usable", () => {
    for (const output of ["", "\n\n", "```\n```\n", "-\n", "# Only a heading\n"]) {
      expect(parsed(output).bullets).toEqual([])
    }
  })
})

const only = (output: string): ExploreBullet | undefined => parsed(output).bullets[0]

const urlOf = (url: string): string | undefined => only(`- A point. [S](${url})\n`)?.link?.url

// Spelled in two pieces so that no script URL stands in the source.
const SCRIPT_URL = ["java", "script:alert(1)"].join("")

describe("links", () => {
  test("strips a site's own trackers only on that site, and keeps the same keys elsewhere", () => {
    expect(urlOf("https://www.youtube.com/watch?v=abc&si=Xy1")).toBe(
      "https://www.youtube.com/watch?v=abc"
    )
    expect(urlOf("https://music.youtube.com/watch?v=abc&si=Xy1")).toBe(
      "https://music.youtube.com/watch?v=abc"
    )
    expect(urlOf("https://youtu.be/abc?si=Xy1")).toBe("https://youtu.be/abc")
    expect(urlOf("https://open.spotify.com/track/1?si=Xy1")).toBe(
      "https://open.spotify.com/track/1"
    )
    expect(urlOf("https://www.linkedin.com/posts/a?trk=public_post")).toBe(
      "https://www.linkedin.com/posts/a"
    )
    expect(urlOf("https://x.com/a/status/1?ref_src=twsrc")).toBe("https://x.com/a/status/1")
    expect(urlOf("https://example.org/view?si=42&trk=7&ref_src=home")).toBe(
      "https://example.org/view?si=42&trk=7&ref_src=home"
    )
    expect(urlOf("https://notyoutube.com/view?si=42")).toBe("https://notyoutube.com/view?si=42")
  })

  test("never takes a URL with user information as a link", () => {
    for (const url of [
      "https://user:pass@example.org/a",
      "https://user@example.org/a",
      "http://:secret@example.org/a",
    ]) {
      expect(only(`- A point. [S](${url})\n`)?.link).toBeUndefined()
      expect(only(`- A point. ${url}\n`)?.link).toBeUndefined()
    }
  })

  test("keeps a bare URL's own closing parenthesis and drops only unmatched closing punctuation", () => {
    expect(only("- Mercury. https://en.wikipedia.org/wiki/Mercury_(planet).\n")).toEqual({
      link: { title: "en.wikipedia.org", url: "https://en.wikipedia.org/wiki/Mercury_(planet)" },
      text: "Mercury.",
    })
    expect(only("- Mercury. https://en.wikipedia.org/wiki/Mercury_(planet)).\n")?.link?.url).toBe(
      "https://en.wikipedia.org/wiki/Mercury_(planet)"
    )
    expect(only("- A point. https://example.org/a).\n")?.link?.url).toBe("https://example.org/a")
    expect(only("- A point. https://example.org/a[1]\n")?.link?.url).toBe(
      "https://example.org/a[1]"
    )
  })

  test("keeps the last link on the line as the source", () => {
    expect(
      only("- A point. [First](https://first.example/a) [Second](https://second.example/b)\n")
    ).toEqual({ link: { title: "Second", url: "https://second.example/b" }, text: "A point." })
  })

  test("keeps the words of a link that stands inside the sentence", () => {
    expect(
      only(
        "- As [Kuhn](https://example.org/kuhn) argued, paradigms shift. [Structure](https://example.org/ssr)\n"
      )
    ).toEqual({
      link: { title: "Structure", url: "https://example.org/ssr" },
      text: "As Kuhn argued, paradigms shift.",
    })
  })

  test("takes an inline link as the source when it is the only one", () => {
    expect(only("- As [Kuhn](https://example.org/kuhn) argued, paradigms shift.\n")).toEqual({
      link: { title: "Kuhn", url: "https://example.org/kuhn" },
      text: "As Kuhn argued, paradigms shift.",
    })
  })

  test("takes a bare URL as the source and names it by its host", () => {
    expect(only("- A point. https://www.example.org/essay?utm_campaign=x\n")).toEqual({
      link: { title: "example.org", url: "https://www.example.org/essay" },
      text: "A point.",
    })
  })

  test("drops emphasis marks from a link's title", () => {
    expect(
      only("- A point. [*H.M.S. Pinafore* libretto](https://example.org/pinafore)\n")?.link
    ).toEqual({
      title: "H.M.S. Pinafore libretto",
      url: "https://example.org/pinafore",
    })
  })

  test("names an untitled link by its host", () => {
    expect(only("- A point. [](https://www.example.org/essay)\n")?.link).toEqual({
      title: "example.org",
      url: "https://www.example.org/essay",
    })
  })

  test("accepts only http and https URLs", () => {
    for (const url of [
      SCRIPT_URL,
      "/relative/path",
      "mailto:a@example.org",
      "ftp://x.org/f",
      "data:text/html,x",
    ]) {
      const bullet = only(`- A point. [Source](${url})\n`)

      expect(bullet?.link).toBeUndefined()
      expect(bullet?.text).toBe("A point. Source")
    }

    expect(parsed(`- A point. [Source](${SCRIPT_URL})\n`).repairs).toEqual([])
  })

  test("strips tracking parameters and text fragments, and keeps the rest of the query", () => {
    expect(
      only(
        "- A point. [S](https://example.org/a?id=7&utm_source=openai&UTM_Medium=x&gclid=1&q=chess#:~:text=found%20here)\n"
      )?.link?.url
    ).toBe("https://example.org/a?id=7&q=chess")
    expect(
      only(
        "- A point. [S](https://example.org/a?fbclid=2&mc_cid=3&mc_eid=4&igshid=5&t=1772732230&)\n"
      )?.link?.url
    ).toBe("https://example.org/a?t=1772732230")
    expect(only("- A point. [S](https://example.org/a?viewfullsite=1)\n")?.link?.url).toBe(
      "https://example.org/a?viewfullsite=1"
    )
    expect(only("- A point. [S](https://example.org/a?utm_source=x)\n")?.link?.url).toBe(
      "https://example.org/a"
    )
    expect(only("- A point. [S](https://example.org/a?)\n")?.link?.url).toBe(
      "https://example.org/a"
    )
    expect(only("- A point. [S](https://example.org/a#section-2)\n")?.link?.url).toBe(
      "https://example.org/a#section-2"
    )
  })

  test("keeps emphasis that is not around a link", () => {
    expect(only(`- The *only* rule, in **bold**, is __this__. ${LINK}\n`)?.text).toBe(
      "The *only* rule, in **bold**, is __this__."
    )
  })

  test("leaves brackets and parentheses that are not links in the text", () => {
    expect(only(`- Kuhn (1962) wrote [sic] of "paradigms" (plural). ${LINK}\n`)?.text).toBe(
      'Kuhn (1962) wrote [sic] of "paradigms" (plural).'
    )
    expect(only("- An array a[0] and a call f(x) and [unclosed\n")).toEqual({
      link: undefined,
      text: "An array a[0] and a call f(x) and [unclosed",
    })
  })

  test("lets a bullet stand without a link, as one that explains from the page alone does", () => {
    const result = parsed("- A point with no source.\n- Another. [S](https://example.org/s)\n")

    expect(result.bullets).toEqual([
      { link: undefined, text: "A point with no source." },
      { link: { title: "S", url: "https://example.org/s" }, text: "Another." },
    ])
    expect(result.repairs).toEqual([])
  })
})

describe("a stream that is cut off", () => {
  test("keeps the typed text and discards a link that was still arriving", () => {
    const parser = createExploreParser()
    parser.push(`- Lasker taught endgames first. ${LINK}\n- Capablanca agreed. [Chess Fund`)

    expect(parser.abort().map(({ type }) => type)).toEqual(["close"])
    expect(parser.bullets()).toEqual([...ONE, { link: undefined, text: "Capablanca agreed." }])
  })

  test("does not take half a URL for a link", () => {
    const parser = createExploreParser()
    parser.push("- Capablanca agreed. [Chess Fundamentals](https://example.org/chess-fu")
    parser.abort()

    expect(parser.bullets()).toEqual([{ link: undefined, text: "Capablanca agreed." }])
  })

  test("discards a bullet marker that had no text yet", () => {
    const parser = createExploreParser()
    parser.push(`- Lasker taught endgames first. ${LINK}\n- `)
    parser.abort()

    expect(parser.bullets()).toEqual(ONE)
  })
})

describe("long lines", () => {
  test("reads long lines of any kind without rereading them per character", () => {
    const lines = [
      " ".repeat(100_000),
      "-".repeat(100_000),
      `- ${"word ".repeat(20_000)}`,
      `- [${"x".repeat(100_000)}`,
      `- (${"[a](b) ".repeat(10_000)}`,
    ]
    const started = performance.now()

    for (const line of lines) {
      const parser = createExploreParser()
      parser.push(`- First. ${LINK}\n${line}\n- Last. ${LINK}\n`)
      parser.end()

      expect(parser.bullets().at(-1)).toEqual({ ...FIRST, text: "Last." })
    }

    expect(performance.now() - started).toBeLessThan(1500)
  })

  test("keeps a bullet whose marker is followed by a long run of spaces", () => {
    expect(parsed(`-${" ".repeat(90)}Lasker taught endgames first. ${LINK}\n`, 3).bullets).toEqual(
      ONE
    )
  })
})

describe("arbitrary output", () => {
  const FRAGMENTS = [
    "- ",
    "* ",
    "1. ",
    "[Title](https://example.org/a)",
    "[Title](https://example.org/a_(b))",
    "([site](https://site.example/x?utm_source=openai))",
    "(",
    ")",
    "[",
    "]",
    "](",
    "https://bare.example/path",
    "http",
    "h",
    SCRIPT_URL,
    "some words here",
    "x",
    " ",
    ".",
    "\n",
    "\n",
    "\n\n",
    "```",
    "## ",
    "**",
  ]

  test("never throws, never leaks a link into text it has closed, at every chunking", () => {
    const random = createRandom(23)

    for (let sample = 0; sample < 500; sample += 1) {
      const length = 1 + Math.floor(random() * 30)
      const output = Array.from(
        { length },
        () => FRAGMENTS[Math.floor(random() * FRAGMENTS.length)] ?? ""
      ).join("")
      const whole = run([output])
      const chunked = run(chunkBySeed(output, sample + 1, 7))

      expect(chunked.bullets).toEqual(whole.bullets)
      expect(chunked.repairs).toEqual(whole.repairs)
    }
  })
})

const abortAfter = (chunks: readonly string[]): ExploreBullet[] => {
  const parser = createExploreParser()

  for (const chunk of chunks) {
    parser.push(chunk)
  }

  parser.abort()

  return parser.bullets()
}

/** Feeds the output at many chunkings, aborts, and requires every chunking to agree. */
const aborted = (output: string): ExploreBullet[] => {
  const whole = abortAfter([output])

  for (const chunks of chunkings(output)) {
    expect(abortAfter(chunks)).toEqual(whole)
  }

  return whole
}

describe("a cut-off response with no bullet markers", () => {
  test("drops a bare link cut off mid-URL and keeps the line's text", () => {
    expect(aborted("A finding. https://example.org/sourc")).toEqual([
      { link: undefined, text: "A finding." },
    ])
  })

  test("drops a markdown link cut off mid-URL after a complete line, and keeps that line", () => {
    expect(
      aborted(
        "First finding. [A](https://example.org/a)\nSecond finding. [B](https://example.org/b"
      )
    ).toEqual([
      { link: { title: "A", url: "https://example.org/a" }, text: "First finding." },
      { link: undefined, text: "Second finding." },
    ])
  })

  test("keeps a link that closed before the cut", () => {
    expect(aborted("A finding. [A](https://example.org/a)")).toEqual([
      { link: { title: "A", url: "https://example.org/a" }, text: "A finding." },
    ])
  })
})
