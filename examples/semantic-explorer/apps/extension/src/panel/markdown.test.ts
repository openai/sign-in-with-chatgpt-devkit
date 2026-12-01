import { describe, expect, test } from "bun:test"

import { failure } from "@semantic-explorer/chatgpt/errors"
import type { ExploreBullet } from "@semantic-explorer/outline/explore-parser"

import type { CompactState } from "./compact-rows"
import { markdownOf, needsCopyExpansion } from "./markdown"
import type { MovementRow } from "./outline-rows"
import { createPanelStore } from "./store"
import type { ExploreState, PanelState } from "./store"
import { PAGE, trailId } from "./tree-ids"

const URL_OF_PAGE = "https://example.com/essay"

const section = (start: number, end: number, heading: string, gist: string): MovementRow => ({
  end,
  final: true,
  gist,
  gistStatus: "done",
  heading,
  start,
  window: 1,
})

const points = (...parts: (readonly [number, string][])[]): CompactState => ({
  error: null,
  parts: parts.map((part) => part.map(([start, text]) => ({ range: { end: start, start }, text }))),
  status: "ready",
})

const bullet = (text: string, title?: string, url?: string): ExploreBullet => ({
  link: title === undefined || url === undefined ? undefined : { title, url },
  text,
})

const found = (...bullets: ExploreBullet[]): ExploreState => ({
  bullets,
  error: null,
  status: "ready",
})

// A page with two sections. The first has its points, one of them explored two levels deep; the
// second's points were never fetched. Nothing is open on screen: copying reads what is loaded.
const loaded = (changes: Partial<PanelState> = {}): PanelState => ({
  ...createPanelStore().getState(),
  compact: new Map([
    [
      0,
      points(
        [
          [0, "Taste can be learned."],
          [1, "Good design is simple."],
        ],
        [[3, "Hard to see, easy to recognise."]]
      ),
    ],
  ]),
  currentURL: URL_OF_PAGE,
  explore: new Map([
    [
      "0/0.1",
      found(
        bullet("Rams lists ten principles.", "Good design", "https://www.vitsoe.com/good-design"),
        bullet("Alexander's nameless quality.")
      ),
    ],
    ["0/0.1/0", found(bullet("Braun products followed them.", "Braun", "https://braun.com/"))],
  ]),
  outline: {
    keys: [0, 5],
    open: new Map(),
    rows: new Map([
      [0, section(0, 4, "What taste is", "Taste is a skill, not a preference.")],
      [5, section(5, 9, "Making things", "Good work comes from caring about the details.")],
    ]),
  },
  trail: [
    { gist: "An essay on whether taste is real.", title: "Taste for Makers", url: URL_OF_PAGE },
    { gist: null, title: "Hackers and Painters", url: "https://example.com/hackers" },
  ],
  ...changes,
})

describe("markdownOf", () => {
  test("a page is a linked heading, its gist, then its sections with everything loaded", () => {
    expect(markdownOf(loaded(), PAGE)).toBe(
      [
        "# [Taste for Makers](https://example.com/essay)",
        "",
        "An essay on whether taste is real.",
        "",
        "- **What taste is**: Taste is a skill, not a preference.",
        "  - Taste can be learned.",
        "  - Good design is simple.",
        "    - Rams lists ten principles. [Good design](https://www.vitsoe.com/good-design)",
        "      - Braun products followed them. [Braun](https://braun.com/)",
        "    - Alexander's nameless quality.",
        "  - Hard to see, easy to recognise.",
        "- **Making things**: Good work comes from caring about the details.",
      ].join("\n")
    )
  })

  test("a section alone starts at the top level", () => {
    expect(markdownOf(loaded(), "5")).toBe(
      "- **Making things**: Good work comes from caring about the details."
    )
    expect(markdownOf(loaded(), "0").split("\n").slice(0, 2)).toEqual([
      "- **What taste is**: Taste is a skill, not a preference.",
      "  - Taste can be learned.",
    ])
  })

  test("a point alone starts at the top level, with its explore bullets under it", () => {
    expect(markdownOf(loaded(), "0/0.1")).toBe(
      [
        "- Good design is simple.",
        "  - Rams lists ten principles. [Good design](https://www.vitsoe.com/good-design)",
        "    - Braun products followed them. [Braun](https://braun.com/)",
        "  - Alexander's nameless quality.",
      ].join("\n")
    )
    expect(markdownOf(loaded(), "0/1.0")).toBe("- Hard to see, easy to recognise.")
  })

  test("an explore bullet alone carries its link and its own children", () => {
    expect(markdownOf(loaded(), "0/0.1/0")).toBe(
      [
        "- Rams lists ten principles. [Good design](https://www.vitsoe.com/good-design)",
        "  - Braun products followed them. [Braun](https://braun.com/)",
      ].join("\n")
    )
    expect(markdownOf(loaded(), "0/0.1/1")).toBe("- Alexander's nameless quality.")
  })

  test("a page of the trail is its heading and its gist", () => {
    const state = loaded()
    expect(markdownOf(state, trailId("https://example.com/hackers"))).toBe(
      "# [Hackers and Painters](https://example.com/hackers)"
    )
    expect(markdownOf(state, trailId(URL_OF_PAGE))).toBe(
      "# [Taste for Makers](https://example.com/essay)\n\nAn essay on whether taste is real."
    )
  })

  test("a current page that is not on the web has a heading with no link", () => {
    const state = loaded({
      currentURL: null,
      outline: { keys: [], open: new Map(), rows: new Map() },
      page: {
        blocks: [],
        fingerprint: "f",
        state: "extracted",
        title: "Local notes | My site",
        url: "file:///notes.html",
      },
    })
    expect(markdownOf(state, PAGE)).toBe("# Local notes")
  })

  test("what isn't loaded is left out, and nothing loaded is asked for", () => {
    const state = loaded({
      compact: new Map([[0, { error: null, parts: [[], []], status: "streaming" }]]),
      explore: new Map([["0/0.0", { bullets: [], error: null, status: "searching" }]]),
      outline: {
        keys: [0],
        open: new Map(),
        rows: new Map([[0, { ...section(0, 4, "What taste is", ""), gistStatus: "streaming" }]]),
      },
    })
    expect(markdownOf(state, "0")).toBe("- **What taste is**")
    // A point that has no text yet copies nothing.
    expect(markdownOf(state, "0/0.0")).toBe("")
  })

  test("a search that failed keeps the bullets it had", () => {
    const state = loaded({
      explore: new Map([
        [
          "0/0.1",
          {
            bullets: [bullet("Kept before the stop.")],
            error: failure("cancelled"),
            status: "error",
          },
        ],
      ]),
    })
    expect(markdownOf(state, "0/0.1")).toBe("- Good design is simple.\n  - Kept before the stop.")
  })
})

describe("needsCopyExpansion", () => {
  const extracted = {
    blocks: [],
    fingerprint: "f",
    state: "extracted" as const,
    title: "Taste for Makers",
    url: URL_OF_PAGE,
  }

  test("page needs expansion while unoutlined, outlining, or missing section points", () => {
    expect(needsCopyExpansion(loaded({ page: extracted, run: { state: "none" } }), PAGE)).toBe(true)
    expect(needsCopyExpansion(loaded({ page: extracted, run: { state: "outlining" } }), PAGE)).toBe(
      true
    )
    // Section 5 has no compact points loaded yet.
    expect(needsCopyExpansion(loaded({ page: extracted, run: { state: "ready" } }), PAGE)).toBe(
      true
    )
    const allReady = loaded({
      compact: new Map([
        [0, points([[0, "First."]])],
        [5, points([[5, "Second."]])],
      ]),
      page: extracted,
      run: { state: "ready" },
    })
    expect(needsCopyExpansion(allReady, PAGE)).toBe(false)
  })

  test("section needs expansion only until its points are ready; points and trail never do", () => {
    const state = loaded({ page: extracted, run: { state: "ready" } })
    expect(needsCopyExpansion(state, "0")).toBe(false)
    expect(needsCopyExpansion(state, "5")).toBe(true)
    expect(needsCopyExpansion(state, "0/0.0")).toBe(false)
    expect(needsCopyExpansion(state, "0/0.1/0")).toBe(false)
    expect(needsCopyExpansion(state, trailId("https://example.com/hackers"))).toBe(false)
  })
})

// A page whose one section has one point with `text`.
const withPoint = (text: string, heading = "Heading"): PanelState =>
  loaded({
    compact: new Map([[0, points([[0, text]])]]),
    explore: new Map(),
    outline: {
      keys: [0],
      open: new Map(),
      rows: new Map([[0, section(0, 4, heading, "A gist.")]]),
    },
  })

describe("escaping", () => {
  test("text that would start another block is escaped where it starts an item", () => {
    expect(markdownOf(withPoint("# not a heading"), "0/0.0")).toBe(String.raw`- \# not a heading`)
    expect(markdownOf(withPoint("> not a quote"), "0/0.0")).toBe(String.raw`- \> not a quote`)
    expect(markdownOf(withPoint("- not nested"), "0/0.0")).toBe(String.raw`- \- not nested`)
    expect(markdownOf(withPoint("1. not numbered"), "0/0.0")).toBe(String.raw`- 1\. not numbered`)
    expect(markdownOf(withPoint("[ ] not a task"), "0/0.0")).toBe(String.raw`- \[ ] not a task`)
    // Inside a line the same characters change nothing, so they're left alone.
    expect(markdownOf(withPoint("Scores of 1. and - and # stay"), "0/0.0")).toBe(
      "- Scores of 1. and - and # stay"
    )
  })

  test("newlines become spaces so text stays in its item", () => {
    expect(markdownOf(withPoint("One line\n\n- and another"), "0/0.0")).toBe(
      "- One line - and another"
    )
  })

  test("a heading's own asterisks are escaped so its bold holds", () => {
    expect(markdownOf(withPoint("Point.", "Use **care** with *args"), "0").split("\n")[0]).toBe(
      String.raw`- **Use \*\*care\*\* with \*args**: A gist.`
    )
  })

  test("code spans are kept as they are, and a stray backtick is dropped", () => {
    expect(markdownOf(withPoint("Call `a*b <c>` then `open"), "0/0.0")).toBe(
      "- Call `a*b <c>` then open"
    )
    expect(markdownOf(withPoint("Use `**` here", "The `**` operator"), "0").split("\n")[0]).toBe(
      "- **The `**` operator**: A gist."
    )
  })

  test("HTML tags outside code are escaped", () => {
    expect(markdownOf(withPoint("The <main> element, and 3 < 4"), "0/0.0")).toBe(
      String.raw`- The \<main> element, and 3 < 4`
    )
  })

  test("links survive brackets in their titles and parentheses in their URLs", () => {
    const state = loaded({
      explore: new Map([
        [
          "0/0.1",
          found(
            bullet(
              "Hume on taste.",
              "Of the [Standard] of Taste",
              "https://en.wikipedia.org/wiki/Taste_(sociology)"
            ),
            bullet("", "Only a source", "https://example.org/a b"),
            bullet("Not a web link.", "Mail", "mailto:someone@example.org")
          ),
        ],
      ]),
    })
    expect(markdownOf(state, "0/0.1").split("\n").slice(1)).toEqual([
      String.raw`  - Hume on taste. [Of the \[Standard\] of Taste](https://en.wikipedia.org/wiki/Taste_%28sociology%29)`,
      "  - [Only a source](https://example.org/a%20b)",
      "  - Not a web link.",
    ])
  })
})
