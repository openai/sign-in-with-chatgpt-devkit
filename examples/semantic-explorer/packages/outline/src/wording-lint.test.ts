import { describe, expect, test } from "bun:test"

import { COMPACT_TIPS } from "./compact-prompt.ts"
import { EXPLORE_TIPS } from "./explore-prompt.ts"
import { OUTLINE_TIPS } from "./outline-prompt.ts"
import { RELATED_TIPS } from "./related-prompt.ts"
import { lintLines, lintWording } from "./wording-lint.ts"

// Rows of the user's outline guide, reworded for web pages: each bad line describes its source.
const BAD = [
  "The post outlines a four-step loop for research said to work 90% of the time.",
  "Three screenshots detail a containerized task-intake pipeline.",
  "An attached diagram shows the rider holding a map while the elephant walks away.",
  "The article argues that choices made over the next year will carry enormous weight.",
  "This section covers the plugin directory and why it is locked down.",
  "The author explains how taste improves with practice.",
  "A chart shows win rate over training time.",
]

const GOOD = [
  "A four-step research loop works about 90% of the time: broad search, four debaters, small experiments, then an automated loop.",
  "A reactivated emotional memory stays editable for about 4–6 hours.",
  "The rider can plan to meditate, but the elephant walks to the phone in bed: the plan loses to the default.",
  "Win rate climbs from 31% to 58% after twenty hours of endgame drills.",
  "A rook is worth five pawns until the endgame, then more.",
  "Set `isolatedModules` to flag features a per-file transpiler cannot handle.",
]

describe("lintWording", () => {
  test("flags every line that describes its source", () => {
    for (const line of BAD) {
      expect(lintWording(line).length).toBeGreaterThan(0)
    }
  })

  test("passes lines that state the substance", () => {
    for (const line of GOOD) {
      expect(lintWording(line)).toEqual([])
    }
  })

  test("names what it found and of which kind", () => {
    expect(lintWording("The article argues that taste improves.")).toEqual([
      { kind: "container", word: "article" },
      { kind: "reporting-verb", word: "argues" },
    ])
    expect(lintWording("Three screenshots detail the pipeline.")).toEqual([
      { kind: "container", word: "screenshots" },
    ])
  })

  test("does not flag a finding stated with a plain verb, or a noun that is also a verb", () => {
    expect(lintWording("Observations show recent warming is unprecedented.")).toEqual([])
    expect(lintWording("Shrinking snow cover and release notes are present-day concerns.")).toEqual(
      []
    )
    expect(lintWording("Bug reports and design notes pile up.")).toEqual([])
  })

  test("does not flag a container word that stands without a determiner", () => {
    expect(lintWording("Pages reload when modules cannot be hot-swapped.")).toEqual([])
    expect(lintWording("CSS images resolve relative to the importing file.")).toEqual([])
  })
})

describe("lintLines", () => {
  test("counts the lines that drew a hit", () => {
    const report = lintLines([...GOOD, ...BAD])

    expect(report.lines).toBe(GOOD.length + BAD.length)
    expect(report.flagged).toBe(BAD.length)
    expect(report.hits.map(({ line }) => line)).toEqual(BAD)
  })
})

const linesBetween = (text: string, from: string): string[] =>
  text
    .slice(text.indexOf(from))
    .split("\n")
    .filter((line) => line.trim() !== "")

describe("the prompts' own examples", () => {
  test("hold to the wording the prompts ask for", () => {
    const gists = linesBetween(OUTLINE_TIPS, "\n## 1..18")
    const points = linesBetween(COMPACT_TIPS, "\n[19..21]")
    const bullets = linesBetween(EXPLORE_TIPS, "\n- Kings one square")
    const related = linesBetween(RELATED_TIPS, "\n- Capablanca")

    expect(gists.length).toBeGreaterThan(0)
    expect(points.length).toBeGreaterThan(0)
    expect(bullets.length).toBeGreaterThan(0)
    expect(related.length).toBeGreaterThan(0)
    expect(lintLines([...gists, ...points, ...bullets, ...related]).hits).toEqual([])
  })
})
