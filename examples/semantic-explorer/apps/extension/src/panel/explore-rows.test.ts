import { expect, test } from "bun:test"

import { applyExploreEvents, applyExploreState, SEARCHING } from "./explore-rows"

test("events change only the bullets they touch, and the others keep their identity", () => {
  const first = { link: { title: "A", url: "https://example.org/a" }, text: "First." }
  const bullets = applyExploreEvents(
    [first],
    [
      { index: 1, type: "open" },
      { delta: "Sec", index: 1, type: "text" },
    ]
  )
  expect(bullets[0]).toBe(first)
  expect(bullets[1]).toEqual({ link: undefined, text: "Sec" })
  const closed = applyExploreEvents(bullets, [
    { bullet: { link: undefined, text: "Second." }, index: 1, type: "close" },
  ])
  expect(closed[0]).toBe(first)
  expect(closed[1]).toEqual({ link: undefined, text: "Second." })
})

test("the first text ends the search, and nothing moves a node back to searching", () => {
  const opened = applyExploreState(SEARCHING, [{ index: 0, type: "open" }])
  expect(opened.status).toBe("searching")
  const writing = applyExploreState(opened, [{ delta: "A", index: 0, type: "text" }])
  expect(writing.status).toBe("streaming")
  expect(applyExploreState(writing, [{ delta: "B", index: 0, type: "text" }]).status).toBe(
    "streaming"
  )
})
