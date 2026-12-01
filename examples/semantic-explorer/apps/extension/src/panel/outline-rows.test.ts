import { describe, expect, test } from "bun:test"

import { createOutlineParser } from "@semantic-explorer/outline/outline-parser"

import {
  applyOutlineEvents,
  dropWindows,
  movementOfRow,
  NO_ROWS,
  rowsFromMovements,
} from "./outline-rows"
import type { OutlineRows } from "./outline-rows"

const headings = (rows: OutlineRows): string[] =>
  rows.keys.map((key) => rows.rows.get(key)?.heading ?? "(missing)")

describe("applyOutlineEvents", () => {
  test("opens a row at its heading line, types the gist in, and finishes it at close", () => {
    const parser = createOutlineParser({ end: 10, start: 1 })

    const opened = applyOutlineEvents(NO_ROWS, [
      { events: parser.push("## 1..4 · First things\ngist: It beg"), gists: "inline", window: 1 },
    ])
    expect(opened.keys).toEqual([1])
    expect(opened.rows.get(1)).toEqual({
      end: 4,
      final: false,
      gist: "It beg",
      gistStatus: "streaming",
      heading: "First things",
      start: 1,
      window: 1,
    })

    const typed = applyOutlineEvents(opened, [
      { events: parser.push("ins here"), gists: "inline", window: 1 },
    ])
    expect(typed.rows.get(1)?.gist).toBe("It begins here")
    expect(typed.rows.get(1)?.gistStatus).toBe("streaming")

    const next = applyOutlineEvents(typed, [
      {
        events: parser.push(".\n## 6..10 · Last things\ngist: It ends."),
        gists: "inline",
        window: 1,
      },
    ])
    // The second movement started at 6, so the first one is final and runs to block 5.
    expect(next.rows.get(1)).toMatchObject({
      end: 5,
      final: true,
      gist: "It begins here.",
      gistStatus: "done",
    })
    expect(next.keys).toEqual([1, 6])

    const done = applyOutlineEvents(next, [{ events: parser.end(), gists: "inline", window: 1 }])
    expect(done.rows.get(6)).toMatchObject({ end: 10, final: true, gistStatus: "done" })
  })

  test("keeps rows in page order when a later window streams before an earlier one", () => {
    const first = createOutlineParser({ end: 10, start: 1 })
    const second = createOutlineParser({ end: 20, start: 11 })
    const third = createOutlineParser({ end: 30, start: 21 })

    let rows = applyOutlineEvents(NO_ROWS, [
      { events: third.push("## 21..30 · Third window\ngist: c\n"), gists: "inline", window: 3 },
    ])
    expect(headings(rows)).toEqual(["Third window"])

    rows = applyOutlineEvents(rows, [
      {
        events: second.push("## 11..15 · Second window, part one\ngist: b\n"),
        gists: "inline",
        window: 2,
      },
      { events: first.push("## 1..10 · First window\ngist: a\n"), gists: "inline", window: 1 },
      {
        events: second.push("## 16..20 · Second window, part two\ngist: b\n"),
        gists: "inline",
        window: 2,
      },
    ])
    expect(headings(rows)).toEqual([
      "First window",
      "Second window, part one",
      "Second window, part two",
      "Third window",
    ])
    expect(rows.keys).toEqual([1, 11, 16, 21])
  })

  test("gist text goes to the row its own window has open", () => {
    const first = createOutlineParser({ end: 10, start: 1 })
    const second = createOutlineParser({ end: 20, start: 11 })
    const rows = applyOutlineEvents(NO_ROWS, [
      { events: first.push("## 1..10 · One\ngist: from the first"), gists: "inline", window: 1 },
      { events: second.push("## 11..20 · Two\ngist: from the second"), gists: "inline", window: 2 },
      { events: first.push(" window"), gists: "inline", window: 1 },
    ])
    expect(rows.rows.get(1)?.gist).toBe("from the first window")
    expect(rows.rows.get(11)?.gist).toBe("from the second")
  })

  test("a batch touches only the rows it is about", () => {
    const parser = createOutlineParser({ end: 10, start: 1 })
    const before = applyOutlineEvents(NO_ROWS, [
      {
        events: parser.push("## 1..4 · One\ngist: a\n## 5..10 · Two\ngist: b"),
        gists: "inline",
        window: 1,
      },
    ])
    const after = applyOutlineEvents(before, [
      { events: parser.push(" and more"), gists: "inline", window: 1 },
    ])

    // Identity is what lets a memoized row skip rendering.
    expect(after.rows.get(1)).toBe(before.rows.get(1))
    expect(after.rows.get(5)).not.toBe(before.rows.get(5))
    expect(after.keys).toBe(before.keys)
  })
})

const structure = (): OutlineRows => {
  const parser = createOutlineParser({ end: 10, start: 1 })
  return applyOutlineEvents(NO_ROWS, [
    {
      events: [...parser.push("## 1..4 · One\n## 5..10 · Two\n"), ...parser.end()],
      gists: "separate",
      window: 1,
    },
  ])
}

describe("separate gists", () => {
  test("a movement that closes without a gist is final but still waiting for its gist", () => {
    const rows = structure()
    expect(rows.rows.get(1)).toMatchObject({
      end: 4,
      final: true,
      gist: "",
      gistStatus: "streaming",
    })
    expect(rows.rows.get(5)).toMatchObject({ end: 10, final: true, gistStatus: "streaming" })
  })

  test("its gist is typed in by its own call and finished with that call's result", () => {
    const typed = applyOutlineEvents(structure(), [
      { kind: "gist", start: 5, delta: "It en" },
      { kind: "gist", start: 5, delta: "ds here" },
    ])
    expect(typed.rows.get(5)).toMatchObject({ gist: "It ends here", gistStatus: "streaming" })

    const done = applyOutlineEvents(typed, [{ kind: "gist-end", start: 5, gist: "It ends here." }])
    expect(done.rows.get(5)).toMatchObject({ gist: "It ends here.", gistStatus: "done" })
    expect(done.keys).toBe(typed.keys)
  })

  test("a failed gist call marks the row, and a retry starts its gist over", () => {
    const failed = applyOutlineEvents(structure(), [
      { kind: "gist", start: 1, delta: "Half a" },
      { kind: "gist-end", start: 1, gist: null },
    ])
    expect(failed.rows.get(1)).toMatchObject({ final: true, gist: "", gistStatus: "failed" })

    const again = applyOutlineEvents(failed, [{ kind: "gist-restart", start: 1 }])
    expect(again.rows.get(1)).toMatchObject({ gist: "", gistStatus: "streaming" })
  })

  test("text for a row that is gone changes nothing", () => {
    const rows = structure()
    expect(applyOutlineEvents(rows, [{ kind: "gist", start: 99, delta: "stray" }])).toBe(rows)
    expect(applyOutlineEvents(rows, [{ kind: "gist-end", start: 99, gist: "stray" }])).toBe(rows)
  })
})

describe("rowsFromMovements", () => {
  test("shows a finished outline as finished rows", () => {
    const rows = rowsFromMovements([
      { gist: "a", heading: "One", id: 1, range: { end: 4, start: 1 } },
      { gist: "b", heading: "Two", id: 2, range: { end: 9, start: 5 } },
    ])
    expect(rows.keys).toEqual([1, 5])
    expect(rows.rows.get(5)).toEqual({
      end: 9,
      final: true,
      gist: "b",
      gistStatus: "done",
      heading: "Two",
      start: 5,
      window: 0,
    })
  })
})

describe("dropWindows", () => {
  test("removes the rows of the named windows and keeps the rest as they were", () => {
    const first = createOutlineParser({ end: 10, start: 1 })
    const second = createOutlineParser({ end: 20, start: 11 })
    const rows = applyOutlineEvents(NO_ROWS, [
      {
        events: [...first.push("## 1..10 · Kept\ngist: a"), ...first.end()],
        gists: "inline",
        window: 1,
      },
      { events: second.push("## 11..20 · Dropped\ngist: b"), gists: "inline", window: 2 },
    ])

    const dropped = dropWindows(rows, [2])
    expect(headings(dropped)).toEqual(["Kept"])
    expect(dropped.rows.get(1)).toBe(rows.rows.get(1))
    expect(dropped.open.has(2)).toBe(false)
  })
})

describe("movementOfRow", () => {
  test("turns a row back into a movement at its position", () => {
    const [key] = rowsFromMovements([
      { gist: "a", heading: "One", id: 7, range: { end: 4, start: 1 } },
    ]).rows.values()
    expect(key === undefined ? null : movementOfRow(key, 3)).toEqual({
      gist: "a",
      heading: "One",
      id: 3,
      range: { end: 4, start: 1 },
    })
  })
})
